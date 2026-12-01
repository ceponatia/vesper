import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { and, eq, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db, images, JOB_STALE_MS } from "../db";
import { newId } from "@/lib/ids";
import { parseOr } from "@/lib/parse";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { SCENE_POSE_UPLOAD_SOURCE } from "@/contracts/images/image-generator-upload";
import { log } from "@/server/log";
import { absoluteImagePath, containedAbsoluteImagePath, imageRelativePath, type StoredImagePath } from "./paths";

export type ImageRow = typeof images.$inferSelect;

export type ImageKind = ImageRow["kind"];

export type ImageEntityKind = NonNullable<ImageRow["entityKind"]>;

export interface ImageFileRef {
  id: string;
  ownerId: string;
  path: string;
}

/**
 * A stored row's file bytes, or null when the file is lost. Every image read is
 * degradable by design (docs/images/asset-registry.md): the row is written before the file, and
 * image_sweep reconciles a row whose file vanished — so a reader falls back to
 * another reference or skips the read rather than failing the turn.
 */
export async function readImageBytes(row: StoredImagePath): Promise<Buffer | null> {
  try {
    return await fs.readFile(absoluteImagePath(row));
  } catch {
    return null;
  }
}

export interface CreateImageAssetOptions {
  ownerId: string;
  kind: ImageKind;
  entityKind?: ImageEntityKind;
  entityId?: string;
  /** Chat scoping for conversation scenes (slice 9) — the images row's SET-NULL FK. */
  chatId?: string;
  /** The assistant message the scene illustrates (inline-transcript anchor, no FK). */
  anchorMessageId?: string;
  prompt?: string;
  sourceImageId?: string;
  meta?: Record<string, unknown>;
}

/** Row-before-file: every asset starts as a pending row (docs/images/asset-registry.md). */
export async function createImageAsset(opts: CreateImageAssetOptions, executor: ImageRowExecutor = db()): Promise<ImageRow> {
  const id = newId();
  const [row] = await executor
    .insert(images)
    .values({
      id,
      ownerId: opts.ownerId,
      kind: opts.kind,
      entityKind: opts.entityKind,
      entityId: opts.entityId,
      chatId: opts.chatId,
      anchorMessageId: opts.anchorMessageId,
      path: imageRelativePath(opts.ownerId, id),
      prompt: opts.prompt ?? "",
      sourceImageId: opts.sourceImageId,
      status: "pending",
      meta: opts.meta ?? {},
    })
    .returning();
  if (!row) throw new Error("images insert returned no row");
  return row;
}

export interface WrittenImageInfo {
  width: number;
  height: number;
  bytes: number;
}

/** Attempt-scoped paths for bytes not yet admitted onto a canonical path. */
export interface StagedFilePaths {
  /** Attempt-unique file; only the attempt that created it may remove it. */
  readonly stagedPath: string;
  /** The row's canonical file path. */
  readonly targetPath: string;
}

/** One byte-preserving file copy waiting for storage admission. */
export interface StagedFileInfo extends StagedFilePaths {
  /** Exact stored bytes the quota decision must admit. */
  readonly bytes: number;
}

/** One newly encoded image, including the dimensions its ready row records. */
export interface StagedImageInfo extends WrittenImageInfo, StagedFilePaths {}

/** Storage encode quality. Exported so reference preparation encodes at the
 * SAME fidelity — preparation must not cost more than storage does, and one
 * constant cannot drift into two answers. */
export const WEBP_QUALITY = 90;

/**
 * Decode guards for the one sharp call every saved buffer passes through: cap
 * the pixel count (a ~1 MB decompression bomb expands to 100+ MP; 40 MP ≈
 * 6300×6300 dwarfs any legitimate avatar/scene image), fail on any decode
 * error, and never expand animation frames. This rasterizes every stored
 * buffer, so it protects all decode paths regardless of their own input checks.
 *
 * Exported so the identity-pack derivation's own `sharp` calls (extract, resize,
 * raw decode) run under the SAME limits as storage rather than a second copy of
 * the numbers that could drift — it re-decodes an already-stored portrait, which
 * is trusted only to the extent this guard makes it so.
 */
export const SHARP_DECODE_LIMITS = { limitInputPixels: 40_000_000, failOn: "error", animated: false } as const;

/**
 * Encode outside every database/advisory lock and write an attempt-unique
 * `*.pending.webp` file. The caller promotes it only after its durable fences
 * and exact-byte storage admission pass. A refusal removes this path, never the
 * canonical file another attempt may already own.
 *
 * Both paths are revalidated beneath canonical DATA_ROOT, and O_NOFOLLOW plus
 * O_EXCL prevents a pre-planted symlink or another attempt from receiving the
 * bytes.
 */
export async function stageWebp(absolutePath: string, buffer: Buffer): Promise<StagedImageInfo> {
  const checkedTargetPath = containedAbsoluteImagePath(absolutePath);
  const { data, info } = await sharp(buffer, SHARP_DECODE_LIMITS)
    .webp({ quality: WEBP_QUALITY })
    .toBuffer({ resolveWithObject: true });

  return {
    ...(await stageEncodedImage(checkedTargetPath, data)),
    width: info.width,
    height: info.height,
  };
}

/** Stage a raster whose encoding and dimensions the caller has already validated. */
export async function stageEncodedImage(absolutePath: string, data: Uint8Array): Promise<StagedFileInfo> {
  const { targetPath, stagedPath } = await freshStagingPaths(absolutePath);
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW;
  const handle = await fs.open(stagedPath, flags, 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await fs.unlink(stagedPath).catch(() => undefined);
    throw error;
  }
  return { stagedPath, targetPath, bytes: data.byteLength };
}

/**
 * Copy one already-stored image byte-for-byte to an attempt-unique stage.
 * Cloning uses this instead of re-encoding a WebP: publication remains a true
 * self-contained copy, while the exact physical byte count joins the same
 * admission protocol as newly encoded images. All file IO completes before the
 * caller opens its install transaction.
 */
export async function stageStoredImageCopy(
  sourceAbsolutePath: string,
  targetAbsolutePath: string,
): Promise<StagedFileInfo> {
  const sourcePath = containedAbsoluteImagePath(sourceAbsolutePath);
  const { targetPath, stagedPath } = await freshStagingPaths(targetAbsolutePath);
  try {
    await fs.copyFile(sourcePath, stagedPath, constants.COPYFILE_EXCL);
    const handle = await fs.open(stagedPath, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      await handle.sync();
      const stat = await handle.stat();
      return { stagedPath, targetPath, bytes: stat.size };
    } finally {
      await handle.close();
    }
  } catch (error) {
    try {
      await fs.unlink(stagedPath);
    } catch {
      // Missing, or crash debris for image_sweep. Never mask the copy failure.
    }
    throw error;
  }
}

/** Promote exactly this attempt's staged bytes to the canonical path. */
export async function promoteStagedWebp(staged: StagedFilePaths): Promise<void> {
  await fs.rename(
    containedAbsoluteImagePath(staged.stagedPath),
    containedAbsoluteImagePath(staged.targetPath),
  );
}

/** Remove exactly this attempt's staging file. Missing means it was promoted. */
export async function discardStagedWebp(staged: StagedFilePaths): Promise<void> {
  try {
    await fs.unlink(containedAbsoluteImagePath(staged.stagedPath));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

/**
 * Immediate staged write for hidden/internal callers that need no later
 * transaction. Visible installs use {@link stageWebp} plus
 * {@link lockImageStorageInstall} instead.
 */
export async function writeWebpAtomic(absolutePath: string, buffer: Buffer): Promise<WrittenImageInfo> {
  const staged = await stageWebp(absolutePath, buffer);
  try {
    await promoteStagedWebp(staged);
    return { width: staged.width, height: staged.height, bytes: staged.bytes };
  } finally {
    await discardStagedWebp(staged);
  }
}

function pendingPathFor(absolutePath: string, attemptId: string): string {
  return absolutePath.endsWith(".webp")
    ? `${absolutePath.slice(0, -".webp".length)}.${attemptId}.pending.webp`
    : `${absolutePath}.${attemptId}.pending.webp`;
}

async function freshStagingPaths(absolutePath: string): Promise<StagedFilePaths> {
  let targetPath = containedAbsoluteImagePath(absolutePath);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  // Directory creation may have exposed a pre-existing symlink component.
  targetPath = containedAbsoluteImagePath(targetPath);
  const stagedPath = containedAbsoluteImagePath(pendingPathFor(targetPath, newId()));
  return { stagedPath, targetPath };
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

const metaSchema = z.record(z.string(), z.unknown());

/**
 * The render lease (docs/images/asset-registry.md §The sweep): epoch
 * milliseconds of the last heartbeat `runImagePipeline` wrote on its own
 * reserved row. Only a `pending` row carries one — saving and failing retire it
 * — and the sweep reads it to tell a render that is still running from one
 * whose process died.
 */
export const RENDER_LEASE_META_KEY = "renderLeaseAtMs";

/**
 * Which attempt a pending row's render is running right now, for a lane that
 * runs more than one provider attempt on one row (the scene chain's rungs). A
 * paid output's early record names the attempt that started it, and lands only
 * while the row still names that attempt ({@link recordPendingRenderOutput}),
 * so a slow record from an attempt the lane has moved past can never overwrite
 * the ids of the attempt now running. A lane with one attempt per row writes
 * none.
 */
export const RENDER_ATTEMPT_META_KEY = "renderAttempt";

/**
 * What a `ready` row never carries: a failure it no longer has, a lease nobody
 * holds, and an attempt fence no render is writing through any more.
 */
export const READY_RETIRED_META_KEYS = ["error", "failedAt", RENDER_LEASE_META_KEY, RENDER_ATTEMPT_META_KEY] as const;

/**
 * The write-path merge: the stored jsonb re-parsed at the trust boundary, minus
 * the keys this transition retires, plus the fields this update contributes.
 * Deliberately NOT built on `imageMeta` — `parseOr` additionally JSON-decodes a
 * string column value and drops a `__proto__` key, and the write path is where
 * that hardening belongs.
 */
function mergeMeta(
  raw: unknown,
  extra: Record<string, unknown>,
  retire: readonly string[] = [],
): Record<string, unknown> {
  const kept = Object.entries(parseOr(metaSchema, raw, {})).filter(([key]) => !retire.includes(key));
  return { ...Object.fromEntries(kept), ...extra };
}

/**
 * The SQL-side form of {@link mergeMeta}: the row's own `meta` (anything but an
 * object reads as `{}`), minus `retire`, plus `patch` — evaluated by Postgres
 * against the version of the row the UPDATE actually writes. A write that must
 * not lose a concurrent one (the lease heartbeat, the sweep's guarded reclaim)
 * merges here instead of reading `meta` into JS and writing it back.
 */
export function mergeMetaSql(patch: Record<string, unknown>, retire: readonly string[] = []): SQL {
  let base: SQL = sql`(case when jsonb_typeof(${images.meta}) = 'object' then ${images.meta} else '{}'::jsonb end)`;
  for (const key of retire) base = sql`(${base} - ${key}::text)`;
  return sql`${base} || ${JSON.stringify(patch)}::jsonb`;
}

/**
 * The failure record a failed row carries: the error text, and `failedAt` —
 * retention's clock (`planFailedImageRetirement` in asset-maintenance.ts),
 * stamped at the failure because `created_at` is when the row was RESERVED. One
 * shape for both writers of a failure: {@link failImage} and the sweep's guarded
 * reclaim.
 */
export function failureStamp(error: string, at: Date = new Date()): { error: string; failedAt: string } {
  return { error: error.slice(0, 500), failedAt: at.toISOString() };
}

/**
 * One render-lease heartbeat: stamp `atMs` on the row while, and only while, it
 * is still `pending`. The merge runs in SQL, so it writes the lease key and
 * nothing else, and a row a save or a failure has already settled is left
 * exactly as that write left it. True when the pending row took the stamp.
 */
export async function refreshRenderLease(imageId: string, atMs: number): Promise<boolean> {
  const touched = await db()
    .update(images)
    .set({ meta: mergeMetaSql({ [RENDER_LEASE_META_KEY]: atMs }) })
    .where(and(eq(images.id, imageId), eq(images.status, "pending")))
    .returning({ id: images.id });
  return touched.length > 0;
}

/**
 * The ids a paid output is fetched again by, as a render's row records them
 * under `meta.render` — the keys `renderAttemptMeta` writes for an undelivered
 * output when the render settles.
 */
export interface PaidRenderOutputRecord {
  predictionId: string;
  undeliveredOutputId: string;
  modelSlug: string;
}

/**
 * The SQL-side merge of `patch` into the row's `meta.render` object — the
 * nested counterpart of {@link mergeMetaSql}, which merges top-level keys only.
 * Anything but an object at `meta` or at `meta.render` reads as `{}`, and every
 * other key of both survives.
 */
function mergeRenderMetaSql(patch: Record<string, unknown>): SQL {
  const base: SQL = sql`(case when jsonb_typeof(${images.meta}) = 'object' then ${images.meta} else '{}'::jsonb end)`;
  const render: SQL = sql`(case when jsonb_typeof(${base} -> 'render') = 'object' then ${base} -> 'render' else '{}'::jsonb end)`;
  return sql`jsonb_set(${base}, '{render}', ${render} || ${JSON.stringify(patch)}::jsonb)`;
}

/**
 * Record a paid output's ids on its render's row BEFORE the output downloads
 * (docs/images/asset-registry.md §The sweep): the workflow, the output, and the
 * model, merged into `meta.render` in SQL while, and only while, the row is
 * still `pending` — the render-lease heartbeat's guard, so a row a save or a
 * failure has already settled is left exactly as that write left it, and a
 * concurrent heartbeat is never lost. True when the pending row took the ids.
 *
 * A settle that carries the attempt's provenance replaces `meta.render` whole,
 * so these ids outlive the render only where nothing replaced them: a process
 * that died mid-download (the sweep's reclaim keeps `meta.render`), or a
 * produce that threw. Either way the row then offers the output for recovery
 * (`paidOutputOffer`).
 *
 * **Fenced to the attempt that started it.** The lane stops waiting for this
 * write after a few seconds while the UPDATE runs on, so a slow record can land
 * after its lane has moved on to another attempt on the same row. `attempt` is
 * the attempt the record belongs to, and the write lands only while the row
 * still names that attempt ({@link RENDER_ATTEMPT_META_KEY}); with no
 * `attempt`, only while the row names none — every lane with one attempt per
 * row, whose rows never carry the key.
 */
export async function recordPendingRenderOutput(
  imageId: string,
  output: PaidRenderOutputRecord,
  attempt?: string,
): Promise<boolean> {
  const touched = await db()
    .update(images)
    .set({
      meta: mergeRenderMetaSql({
        predictionId: output.predictionId,
        undeliveredOutputId: output.undeliveredOutputId,
        modelSlug: output.modelSlug,
      }),
    })
    .where(and(
      eq(images.id, imageId),
      eq(images.status, "pending"),
      sql`coalesce(${images.meta} ->> ${RENDER_ATTEMPT_META_KEY}::text, '') = ${attempt ?? ""}`,
    ))
    .returning({ id: images.id });
  return touched.length > 0;
}

export type ImageRowTransaction = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

/** A connection or a transaction, for a write that must ride the caller's lock. */
export type ImageRowExecutor = ReturnType<typeof db> | ImageRowTransaction;

/**
 * Fail the `pending` rows among `imageIds` whose render is known to be
 * abandoned — the caller has positive evidence its owner died, such as the
 * reference-view build lease that ran it expiring — unless a row still holds a
 * live render lease (beaten within `JOB_STALE_MS` of `now`), which says the
 * render itself is still running and is left alone.
 *
 * The sweep's guarded reclaim shape (`reclaimStalePendingRows`): one UPDATE
 * whose own WHERE re-checks `status = 'pending'` and the lease against the row
 * it writes, the failure stamp merged in SQL, the lease retired, and every
 * other key — `meta.render` with a paid output's ids included — kept. A lease
 * that is not a JSON number reads as no lease. Returns the rows it failed, as
 * they now read.
 */
export async function reclaimAbandonedRenderRows(
  executor: ImageRowExecutor,
  imageIds: readonly string[],
  error: string,
  now: Date,
): Promise<Array<Pick<ImageRow, "id" | "status" | "meta">>> {
  if (imageIds.length === 0) return [];
  const lease = sql`${images.meta} -> ${RENDER_LEASE_META_KEY}::text`;
  const leaseAtMs = sql`(${images.meta} ->> ${RENDER_LEASE_META_KEY}::text)::numeric`;
  const abandoned = sql`case
    when jsonb_typeof(${lease}) = 'number' then ${leaseAtMs} < ${now.getTime() - JOB_STALE_MS}::numeric
    else true
  end`;
  const reclaimed = await executor
    .update(images)
    .set({ status: "failed", meta: mergeMetaSql(failureStamp(error, now), [RENDER_LEASE_META_KEY]) })
    .where(and(inArray(images.id, [...imageIds]), eq(images.status, "pending"), abandoned))
    .returning({ id: images.id, status: images.status, meta: images.meta });
  return reclaimed;
}

/**
 * An images row's jsonb `meta` as a plain record for READING one stored field
 * (`lookKey`, `source`, `error`) — `{}` for null, an array, or any non-object,
 * so a caller's field lookup simply misses instead of throwing.
 */
export function imageMeta(meta: unknown): Record<string, unknown> {
  return typeof meta === "object" && meta !== null && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
}

/**
 * Completes the row-before-file protocol for a generated buffer. Conversion
 * or write failure marks the row failed instead of throwing; the returned row
 * carries the final status.
 *
 * `extraMeta` is the producer's contribution to the row's meta (the render
 * provenance under `render`), merged in the SAME update as the file facts so
 * the row never says "ready" without it. The file facts win a key collision —
 * width/height/bytes describe the file that actually landed.
 *
 * A `ready` row carries no `error`, `failedAt` or render lease. A render can
 * land on a row that is already `failed` — the sweep reclaimed it while the
 * render was still running — and the image is real and paid for, so the row
 * becomes `ready` anyway, cleanly, with an `images.save_late_landing` warning.
 *
 * WebP encoding lands at an attempt-unique staging path before the install
 * transaction. The transaction takes the owner's storage lock, locks the row,
 * admits the exact encoded replacement delta, promotes the staged bytes and
 * updates the row. The locked status therefore records a sweep reclaim that
 * won before the install, and the ready write clears that reclaim's failure.
 * A quota refusal removes only this attempt's staged file and fails a fresh
 * pending/failed row without losing the render's recovery metadata.
 */
export async function saveImageBuffer(
  imageId: string,
  buffer: Buffer,
  sink?: DiagnosticSink,
  extraMeta?: Record<string, unknown>,
): Promise<ImageRow | null> {
  const [row] = await db().select().from(images).where(eq(images.id, imageId)).limit(1);
  if (!row) {
    sink?.push(diag("error", "images.save_missing_row", `no images row for ${imageId}`));
    return null;
  }
  let staged: StagedImageInfo | null = null;
  try {
    const candidate = await stageWebp(absoluteImagePath(row), buffer);
    staged = candidate;
    const result = await db().transaction(async (tx) => {
      const admission = await lockImageStorageInstall(tx, row.ownerId, row.id, candidate.bytes);
      if (admission.status === "missing") return { status: "missing" as const, row: null };
      if (admission.status === "quota") {
        // Ordinary writers reserve a fresh pending row. Preserve a pre-existing
        // ready replacement rather than turning valid old bytes into a failed
        // row merely because its proposed replacement was larger.
        if (admission.row.status === "ready") return { status: "quota" as const, row: null };
        const [failed] = await tx
          .update(images)
          .set({
            status: "failed",
            meta: mergeMeta(
              admission.row.meta,
              { ...(extraMeta ?? {}), ...failureStamp("image storage quota reached") },
              [RENDER_LEASE_META_KEY],
            ),
          })
          .where(and(eq(images.id, imageId), eq(images.ownerId, row.ownerId)))
          .returning();
        return { status: "quota" as const, row: failed ?? null };
      }

      await promoteStagedWebp(candidate);
      const info = { width: candidate.width, height: candidate.height, bytes: candidate.bytes };
      const [updated] = await tx
        .update(images)
        // `bytes` is also the storage-quota column; it lands in the transaction
        // whose owner lock admitted these exact encoded bytes.
        .set({
          status: "ready",
          bytes: info.bytes,
          meta: mergeMeta(admission.row.meta, { ...(extraMeta ?? {}), ...info }, READY_RETIRED_META_KEYS),
        })
        .where(and(eq(images.id, imageId), eq(images.ownerId, row.ownerId)))
        .returning();
      if (updated === undefined) throw new Error("locked image row vanished during storage install");
      return { status: "installed" as const, row: updated, previous: admission.row };
    });

    if (result.status === "missing") {
      sink?.push(diag("error", "images.save_missing_row", `no images row for ${imageId}`));
      return null;
    }
    if (result.status === "quota") {
      sink?.push(diag("warn", "images.storage_quota_exceeded", "the encoded image exceeds the owner's storage quota", {
        context: { imageId },
      }));
      return result.row;
    }
    if (result.previous.status === "failed") reportLateLanding(result.previous, sink);
    return result.row;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sink?.push(diag("error", "images.save_failed", message.slice(0, 300), { context: { imageId } }));
    return failImage(imageId, message, extraMeta);
  } finally {
    if (staged !== null) {
      try {
        await discardStagedWebp(staged);
      } catch (error) {
        log.warn("images", "image staging cleanup failed; the sweep will collect it", {
          imageId,
          error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
        });
      }
    }
  }
}

/**
 * A render landed on a row that was already `failed`, and the save made it
 * `ready`. The diagnostic makes the resurrection deliberate and visible: the
 * log line pairs with the sweep's own "stale pending row marked failed".
 */
function reportLateLanding(row: ImageRow, sink: DiagnosticSink | undefined): void {
  const previous = imageMeta(row.meta);
  const context = {
    imageId: row.id,
    ...(typeof previous.error === "string" ? { clearedError: previous.error.slice(0, 300) } : {}),
    ...(typeof previous.failedAt === "string" ? { failedAt: previous.failedAt } : {}),
  };
  sink?.push(
    diag("warn", "images.save_late_landing", "a render landed on a row already marked failed; the row is ready", {
      context,
    }),
  );
  log.warn("images", "late render landed on a failed row; marked ready", context);
}

/** The asset classes the Gallery hub may act on (list / favorite / delete). */
export const GALLERY_IMAGE_KINDS = ["scene", "portrait_variant", "entity"] as const satisfies readonly ImageKind[];

/**
 * The authored portrait kinds: what the portrait studio lists and addresses, and
 * the ONLY kinds `promoteVariant` may make a character's candidate avatar. Since
 * acceptance only ever accepts the current candidate, this is also what can
 * become a character's identity source. A positive list, so a chat scene, a look
 * anchor or a hidden render input filed under the same character can never be
 * promoted, whatever new kind is added later.
 */
export const PORTRAIT_IMAGE_KINDS = ["avatar", "portrait_variant"] as const satisfies readonly ImageKind[];

/**
 * Kinds that are INTERNAL operational assets, never user-visible ones: the
 * identity face crop, the identity-trial render output, the
 * Advanced Image Lab's control fixtures and experiment renders, the Image
 * Generator's run outputs, a character's reference views, and the full-body
 * images those views are built from.
 * Their owner may read one — the crop editor, the trial review UI, the lab's
 * fixtures panel, the studio's reference-view grid and its body-image area have
 * to display them — but
 * they must be absent from every listing, copy, cross-owner read and quota sum:
 *
 * - the character read's portrait strip (`api/characters/[id]/route.ts` GET);
 * - `cloneEntityImages` — a copied or published character DERIVES its own pack
 *   rather than inheriting the origin's hidden bytes;
 * - the public file-serving widening in `api/images/[id]/file/route.ts`, so a
 *   hidden crop of a PUBLIC character still stops at its owner;
 * - the per-owner storage quota - these bytes are the system's bookkeeping,
 *   not the user's stored images, so neither the exact install lock below nor
 *   API preflight counts them (`imageRenderRejection`'s `outputKind` skips the
 *   reservation for these kinds). Player-uploaded poses use the private Generator
 *   storage class but count toward quota; they are not system bookkeeping.
 *
 * Surfaces that filter by a POSITIVE kind list — the Gallery tabs, the chat asset
 * queries, and `PORTRAIT_IMAGE_KINDS` (which backs the portrait studio's
 * GET/DELETE and `promoteVariant`) — exclude these by construction and need
 * nothing from here. A new surface subtracts them with this list rather than repeating
 * the literal.
 */
export const HIDDEN_IMAGE_KINDS = [
  "identity_face_crop",
  "identity_trial_output",
  "lab_control",
  "lab_output",
  "generator_output",
  "reference_view",
  "body_reference",
] as const satisfies readonly ImageKind[];

/** The same counted-row set for unlocked preflight and exact installs. */
export function imageStorageQuotaCondition() {
  return or(
    notInArray(images.kind, [...HIDDEN_IMAGE_KINDS]),
    and(eq(images.kind, "generator_output"), sql`${images.meta} ->> 'source' = ${SCENE_POSE_UPLOAD_SOURCE}`),
  );
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Total stored bytes admitted for one owner's visible images. */
export function storageQuotaBytes(): number {
  return envInt("LIMIT_STORAGE_BYTES", 2 * 1024 * 1024 * 1024);
}

export interface ImageStorageQuotaDecision {
  readonly allowed: boolean;
  readonly limit: number;
  /** Visible bytes committed before this replacement. */
  readonly used: number;
  readonly remaining: number;
}

export type ImageStorageInstallAdmission =
  | { readonly status: "admitted"; readonly row: ImageRow; readonly quota: ImageStorageQuotaDecision }
  | { readonly status: "quota"; readonly row: ImageRow; readonly quota: ImageStorageQuotaDecision }
  | { readonly status: "missing" };

/**
 * Admit a new row's exact stored bytes under the canonical owner lock. The row
 * does not exist yet, so there is no row lock to take. A caller already holding
 * the owner lock may credit bytes from a scoped asset it retires in the same
 * transaction. The caller may promote its stage and insert the ready row only while
 * this transaction still holds the lock.
 */
export async function lockNewImageStorageInstall(
  tx: ImageRowTransaction,
  ownerId: string,
  kind: ImageKind,
  storedBytes: number,
  retiredBytes = 0,
): Promise<ImageStorageQuotaDecision> {
  await lockImageStorageOwner(tx, ownerId);
  return imageStorageQuotaDecision(tx, ownerId, kind, retiredBytes, storedBytes);
}

/**
 * Serialize one exact-byte image install for an owner.
 *
 * The caller supplies an open transaction and, after this returns `admitted`,
 * performs only fast fence checks, the staged-file promotion and its row writes
 * before committing. The lock order is canonical: owner storage advisory lock,
 * target image row, quota sum, then any attempt/job row the caller must fence.
 * Every visible writer takes the same owner lock, so two near-ceiling installs
 * cannot both decide from the same headroom. Hidden kinds skip the sum but keep
 * the same row lock and staged promotion protocol.
 *
 * `used - row.bytes + encodedBytes` is the projected total: replacing an
 * existing file costs only its byte delta. Slow decode/encode never runs here.
 */
export async function lockImageStorageInstall(
  tx: ImageRowTransaction,
  ownerId: string,
  imageId: string,
  encodedBytes: number,
): Promise<ImageStorageInstallAdmission> {
  await lockImageStorageOwner(tx, ownerId);
  const [row] = await tx
    .select()
    .from(images)
    .where(and(eq(images.id, imageId), eq(images.ownerId, ownerId)))
    .limit(1)
    .for("update");
  if (row === undefined) return { status: "missing" };

  const scenePose = row.kind === "generator_output" && imageMeta(row.meta)["source"] === SCENE_POSE_UPLOAD_SOURCE;
  const quota = await imageStorageQuotaDecision(tx, ownerId, row.kind, row.bytes, encodedBytes, scenePose);
  return quota.allowed ? { status: "admitted", row, quota } : { status: "quota", row, quota };
}

export async function lockImageStorageOwner(tx: ImageRowTransaction, ownerId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`image_storage:${ownerId}`}, 0))`);
}

async function imageStorageQuotaDecision(
  tx: ImageRowTransaction,
  ownerId: string,
  kind: ImageKind,
  replacedBytes: number,
  installedBytes: number,
  countHidden = false,
): Promise<ImageStorageQuotaDecision> {
  const limit = storageQuotaBytes();
  const hidden = !countHidden && HIDDEN_IMAGE_KINDS.some((hiddenKind) => hiddenKind === kind);
  if (hidden) {
    return { allowed: true, limit, used: 0, remaining: limit };
  }

  const [usage] = await tx
    .select({ used: sql<number>`COALESCE(SUM(${images.bytes}), 0)::bigint` })
    .from(images)
    .where(and(eq(images.ownerId, ownerId), imageStorageQuotaCondition()));
  const used = Number(usage?.used ?? 0);
  const allowed = used - replacedBytes + installedBytes <= limit;
  return { allowed, limit, used, remaining: Math.max(0, limit - used) };
}

/**
 * Kinds that are CHAT content (#436): the chat's scenes and selfies, its
 * look/place render anchors and the player's uploads. Unlike
 * `HIDDEN_IMAGE_KINDS` these are user-visible — their OWNER lists and reads them
 * in the chat, and scenes in the Gallery, before and after the chat is deleted —
 * but they never cross an owner boundary, even when filed against an entity the
 * owner has published. A chat scene is filed under the chat's primary character,
 * so without this a public character would publish every scene its author's
 * conversations produced.
 *
 * The rule is keyed on the KIND, not on `chat_id`, because it has to survive chat
 * deletion: `images.chat_id` is SET NULL when a chat goes and the scene stays in
 * the Gallery, detached. The kind is a durable provenance marker here — every
 * `scene` row filed under an entity has only ever been written by the
 * character-chat lane (`renderCharacterSceneImage`, including pre-conversation
 * rows that never carried a `chat_id`) or copied from one by a clone; the retired
 * session lane filed its scenes with no entity at all.
 *
 * Subtracted, beside the hidden kinds, wherever a read or copy crosses an owner
 * boundary: the public file-serving widening, the character read's foreign
 * preview strip, and a cross-account `cloneEntityImages` (an owner's clone of
 * their own character keeps them, still under their kind, so they stay owner-only
 * on the copy). Owner-scoped surfaces need nothing from here. Use
 * {@link UNSHAREABLE_IMAGE_KINDS} for the union.
 */
export const CHAT_PRIVATE_IMAGE_KINDS = [
  "scene",
  "chat_look",
  "chat_place",
  "chat_upload",
] as const satisfies readonly ImageKind[];

/** Owner-provided inputs which count toward quota and never travel with a clone. */
export const PRIVATE_LIBRARY_INPUT_KINDS = ["item_reference"] as const satisfies readonly ImageKind[];

/** The single list subtracted by cross-owner reads and copies. */
export const UNSHAREABLE_IMAGE_KINDS = [
  ...HIDDEN_IMAGE_KINDS,
  ...CHAT_PRIVATE_IMAGE_KINDS,
  ...PRIVATE_LIBRARY_INPUT_KINDS,
] as const satisfies readonly ImageKind[];

/** Whether an image of this kind may ever be served or copied to another account. */
export function isShareableImageKind(kind: string): boolean {
  return !UNSHAREABLE_IMAGE_KINDS.some((unshareable) => unshareable === kind);
}

/**
 * `extraMeta` rides the same update as the error text; the error wins a collision.
 *
 * `failedAt` is stamped here because `created_at` is when the row was RESERVED,
 * not when it failed — a row that was `ready` for a month before its file
 * vanished fails today. Retention reads this stamp
 * (`planFailedImageRetirement` in asset-maintenance.ts), so writing it wherever a
 * failure is recorded — here, and in the sweep's guarded reclaim through the same
 * {@link failureStamp} — is what keeps that clock honest. A failed row holds no
 * render lease.
 */
export async function failImage(
  imageId: string,
  error: string,
  extraMeta?: Record<string, unknown>,
): Promise<ImageRow | null> {
  const [row] = await db().select({ meta: images.meta }).from(images).where(eq(images.id, imageId)).limit(1);
  const [updated] = await db()
    .update(images)
    .set({
      status: "failed",
      meta: mergeMeta(row?.meta, { ...(extraMeta ?? {}), ...failureStamp(error) }, [RENDER_LEASE_META_KEY]),
    })
    .where(eq(images.id, imageId))
    .returning();
  return updated ?? null;
}
