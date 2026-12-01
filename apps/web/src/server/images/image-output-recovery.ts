import { cleanupImageProviderTasks, WIRO_OUTPUT_OFFER_KEY } from "./image-provider-tasks";
import { and, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import { IMAGE_TARGET_ASPECT } from "@vesper/image-system/catalog";
import { diag, DiagnosticCollector, teeSink, type DiagnosticSink } from "@/contracts/diagnostics";
import { newId } from "@/lib/ids";
import { log, logDiagnostics } from "@/server/log";
import {
  claimOwnerJobSlot,
  db,
  images,
  jobs,
  JOB_HEARTBEAT_INTERVAL_MS,
  JOB_STALE_MS,
  type JobType,
} from "../db";
import {
  discardStagedWebp,
  imageMeta,
  lockImageStorageInstall,
  mergeMetaSql,
  promoteStagedWebp,
  READY_RETIRED_META_KEYS,
  RENDER_LEASE_META_KEY,
  stageWebp,
  type ImageKind,
  type ImageRow,
  type ImageStorageQuotaDecision,
  type StagedImageInfo,
} from "./asset-storage";
import {
  PAID_OUTPUT_UNAVAILABLE_KEY,
  paidOutputOffer,
  recordedShapeRequest,
  recoveredOutputMeta,
  recoverPaidOutput,
  type PaidOutput,
  type PaidOutputLaneShape,
} from "./paid-output";
import type { ShapedProviderOutput } from "./provider-output-shape";
import { absoluteImagePath } from "./paths";
import { linkTrackedEntityImage } from "./entity-image-link";
import { publishChatPlace } from "./chat-place-publication";
import { currentChatLook } from "../engine/chat-reference-look-authority";
import { CHAT_REFERENCE_KEY, isChatReference, markChatReferencePublished, markChatReferenceStale } from "./chat-reference-tracking";

/**
 * **RECOVERING A PAID OUTPUT IN PLACE** — a failed portrait variant, avatar or
 * scene (a selfie included) or tracked Wiro entity image whose render was billed but never delivered,
 * fetched again and stored on its own row, with no new render.
 *
 * The failed row records the workflow and the output under `meta.render`
 * (`paidOutputOffer`, `paid-output.ts`): with the failure itself, or before the
 * download started when the process died mid-download. Recovery turns that row
 * into the render it should have been - `ready`, with the output's bytes at its
 * own path - without a second provider submission or budget charge. It still
 * takes a durable owner job slot and exact storage admission. Reference views
 * keep their own recovery
 * (`reference-view-recovery.ts`), because their attempt rows, not their images
 * rows, are what the sheet reads.
 *
 * **The claim** is a heartbeat-live job row plus the image row, committed in
 * one transaction. A guarded transition re-checks the offer, stamps a render
 * lease, and names this run with a claim token (`meta.recoveryClaim`);
 * `claimOwnerJobSlot` serializes the same transaction against every other job
 * the owner has in flight. From there the row
 * reads as a live render to everything else: the sweep leaves it alone while
 * the lease beats, retention never sees a `failed` row, the studio and the chat
 * poll it like a render in progress, and a second recovery answers `busy`. The
 * row keeps its `error` and `failedAt` through the claim, so a recovery that
 * gives the row back leaves retention's clock exactly where it was. Every write
 * that ends the claim is guarded on the token and settles the job. Install also
 * requires that job still be running and heartbeat-live, so work stale enough
 * to free owner/global capacity cannot land later:
 *
 * - **Recovered:** `→ ready`, with the file facts, the output's shape recorded
 *   where a render records its own, `recoveredFrom`, and the failure, lease,
 *   withdrawal and claim keys retired. The token guard also accepts a row the
 *   sweep reclaimed under this run (its lease went quiet on a database
 *   hiccup), exactly as a late landing saves onto a reclaimed row.
 * - **Transient failure:** `→ failed`, lease and claim retired; the original
 *   `error` and `failedAt` stand and the offer stands.
 * - **Permanent failure** (the provider shows the output is gone, or the bytes
 *   can never be decoded): `→ failed` with `recoveryUnavailableAt`; the offer
 *   is withdrawn.
 * - **Storage refusal:** the attempt's unique staged file is removed, the row
 *   returns to `failed`, the job settles and the offer stands.
 * - **The process dies, its durable job can no longer be renewed, or the image
 *   authority is definitively lost:** the one job-authoritative heartbeat
 *   stops renewing both claims. Lost image authority promptly releases the
 *   matching running job; an uncertain database failure leaves it to lapse.
 *   After `JOB_STALE_MS` any remaining job no longer consumes capacity and the
 *   sweep reclaims a pending row, keeping `meta.render`, so the offer stands.
 * - **The owner deletes the row mid-recovery:** the answer is `not_found`, and
 *   a file already written is an orphan the sweep removes. Retention never
 *   deletes a claimed row: its purge is guarded on `failed`
 *   (`purgeRetiredFailedRows`).
 *
 * Avatar and scene recovery do not move their pointers. An entity has only
 * one visible image, so its tracked Wiro recovery publishes against the
 * pointer captured at reservation and never overwrites a newer choice.
 *
 * Fetch, decode and WebP encoding run outside every database/advisory lock. The
 * encoded bytes stay at an attempt-unique `*.pending.webp` path until the shared
 * per-owner storage lock admits their exact replacement delta; only then are
 * they promoted and the image/job settled. Every answer is a value and nothing
 * here throws.
 */

/** The one live spelling of the recovery's diagnostic scope. */
const SCOPE = "images.output_recovery";

/** A failed row's paid output was stored on it, with no new render. */
export const IMAGE_OUTPUT_RECOVERED = `${SCOPE}.recovered`;

/** A failed row's paid output can never be fetched or stored; its offer was withdrawn. */
export const IMAGE_OUTPUT_EXPIRED = `${SCOPE}.expired`;

/** A failed row's paid output could not be recovered this time; its offer stands. */
export const IMAGE_OUTPUT_UNAVAILABLE = `${SCOPE}.unavailable`;

/** The kinds recovered in place. A reference view has its own recovery and answers `ineligible` here. */
export const RECOVERABLE_IMAGE_KINDS = ["avatar", "portrait_variant", "scene", "entity", "chat_place", "chat_look"] as const satisfies readonly ImageKind[];

type RecoverableImageKind = (typeof RECOVERABLE_IMAGE_KINDS)[number];

function isRecoverableKind(kind: ImageKind): kind is RecoverableImageKind {
  return (RECOVERABLE_IMAGE_KINDS as readonly ImageKind[]).includes(kind);
}

/**
 * What each lane's live render asks for, which a recovery crops toward when the
 * failed row recorded no shape of its own (a render whose process died
 * mid-download records only its ids). Each lane renders at Vesper's 3:4 target
 * (`IMAGE_TARGET_ASPECT`) on its own profile task, with nothing expected back.
 */
const LANE_SHAPES: Readonly<Record<RecoverableImageKind, PaidOutputLaneShape>> = {
  avatar: { task: "portrait", targetRatio: IMAGE_TARGET_ASPECT, expectedAspect: null },
  portrait_variant: { task: "variant", targetRatio: IMAGE_TARGET_ASPECT, expectedAspect: null },
  scene: { task: "scene", targetRatio: IMAGE_TARGET_ASPECT, expectedAspect: null },
  entity: { task: "item", targetRatio: 1, expectedAspect: null },
  chat_place: { task: "chat_place", targetRatio: 1.5, expectedAspect: null },
  chat_look: { task: "chat_look", targetRatio: IMAGE_TARGET_ASPECT, expectedAspect: null },
};

/** Reuse the ordinary lane's job vocabulary; the payload marks this as recovery. */
const RECOVERY_JOB_TYPES = {
  avatar: "avatar",
  portrait_variant: "portrait_variant",
  scene: "scene_image",
  entity: "entity_image",
  chat_place: "chat_place_image",
  chat_look: "chat_look_image",
} as const satisfies Readonly<Record<RecoverableImageKind, JobType>>;

const RECOVERY_JOB_TYPE_VALUES = Object.values(RECOVERY_JOB_TYPES);

/** The meta key naming the recovery run that holds a claimed row. */
export const RECOVERY_CLAIM_META_KEY = "recoveryClaim";

/**
 * Whether a row offers its paid output for in-place recovery right now: a kind
 * recovered in place, and a `failed` row whose output is on offer. The DTO's
 * `recoverable` flag. Never throws.
 */
export function imageOutputRecoverable(row: Pick<ImageRow, "id" | "kind" | "status" | "meta">): boolean {
  const offer = paidOutputOffer(row);
  return isRecoverableKind(row.kind) && offer.state === "on_offer" &&
    eligibleLaneOffer(row, offer.output);
}

function eligibleLaneOffer(row: Pick<ImageRow, "kind" | "meta">, output: PaidOutput): boolean {
  if (isChatReference(row.kind)) return output.provider === "wiro" && typeof imageMeta(row.meta)[CHAT_REFERENCE_KEY] === "string";
  return row.kind !== "entity" || output.provider === "wiro";
}

/**
 * Why a recovery did not store anything. `busy` — a render or another recovery
 * holds the row; `ineligible` — the row is not a failed render of a kind
 * recovered in place with a paid output to offer; `expired` — the provider has
 * shown the output is gone for good; `unavailable` — this attempt failed and the
 * offer stands.
 */
export type ImageOutputRecoveryRefusal = "not_found" | "ineligible" | "busy" | "expired" | "unavailable";

export type RecoverImageOutputResult =
  | { status: "recovered"; image: ImageRow }
  | { status: "job_cap"; active: number; limit: number }
  | { status: "quota"; quota: ImageStorageQuotaDecision }
  | { status: ImageOutputRecoveryRefusal };

export interface RecoverImageOutputInput {
  imageId: string;
  ownerId: string;
  /** Where the recovery's diagnostics are also said. They always reach the process log. */
  sink?: DiagnosticSink;
  /** API-owned image-lane breaker feedback; only paid-output fetch calls it. */
  reportProviderOutcome?: (ok: boolean) => void;
}

/** Recover one failed row's paid output onto the row itself. Never throws. */
export async function recoverImageOutput(input: RecoverImageOutputInput): Promise<RecoverImageOutputResult> {
  const collected = new DiagnosticCollector();
  const sink: DiagnosticSink = input.sink ? teeSink(input.sink, collected) : collected;
  try {
    return await recover(input, sink);
  } catch (error) {
    // Only the reads and the claim itself reach here: a run that holds the
    // claim answers for itself and gives the row back.
    reportUnavailable(sink, { imageId: input.imageId }, "error", errorText(error));
    return { status: "unavailable" };
  } finally {
    logDiagnostics(SCOPE, collected.items, { imageId: input.imageId });
  }
}

/** What the row offers right now, or why it offers nothing to this request. */
type OfferRead =
  | { readonly ok: true; readonly kind: RecoverableImageKind; readonly output: PaidOutput }
  | { readonly ok: false; readonly refusal: ImageOutputRecoveryRefusal };

function readOffer(row: ImageRow | undefined): OfferRead {
  if (row === undefined) return { ok: false, refusal: "not_found" };
  if (!isRecoverableKind(row.kind)) return { ok: false, refusal: "ineligible" };
  if (row.status === "pending") return { ok: false, refusal: "busy" };
  if (row.status !== "failed") return { ok: false, refusal: "ineligible" };
  const offer = paidOutputOffer(row);
  if (offer.state === "withdrawn") return { ok: false, refusal: "expired" };
  if (offer.state === "none" || !eligibleLaneOffer(row, offer.output)) return { ok: false, refusal: "ineligible" };
  return { ok: true, kind: row.kind, output: offer.output };
}

async function readOwnedRow(imageId: string, ownerId: string): Promise<ImageRow | undefined> {
  const [row] = await db()
    .select()
    .from(images)
    .where(and(eq(images.id, imageId), eq(images.ownerId, ownerId)))
    .limit(1);
  return row;
}

async function recover(input: RecoverImageOutputInput, sink: DiagnosticSink): Promise<RecoverImageOutputResult> {
  const read = readOffer(await readOwnedRow(input.imageId, input.ownerId));
  if (!read.ok) return { status: read.refusal };
  const token = newId();
  const claim = await claimRow(input.ownerId, read.kind, read.output, token, new Date());
  if (!claim.ok && claim.status === "job_cap") {
    return { status: "job_cap", active: claim.active, limit: claim.limit };
  }
  if (!claim.ok) {
    // The row moved between the read and the claim: answer for what it is now.
    // A row that still reads as an offer lost the claim to another request.
    const now = readOffer(await readOwnedRow(input.imageId, input.ownerId));
    return { status: now.ok ? "busy" : now.refusal };
  }
  const claimed = claim.row;
  const context = { imageId: claimed.id, kind: read.kind, workflowId: read.output.workflowId };
  const stopBeating = beatRecoveryClaim(claim.jobId, input.ownerId, claimed.id, token);
  try {
    return await recoverUnderClaim(input, claimed, read.kind, read.output, token, claim.jobId, context, sink);
  } catch (error) {
    // A defect, or the disk or the database failing after the bytes decoded:
    // transient, so the row goes back with its offer standing.
    reportUnavailable(sink, context, "error", errorText(error));
    await endClaim(claimed.id, input.ownerId, token, claim.jobId, "transient", {
      code: IMAGE_OUTPUT_UNAVAILABLE,
      error: errorText(error),
    });
    return { status: "unavailable" };
  } finally {
    stopBeating();
  }
}

/** Everything after the claim: fetch, decode, shape, write, install. */
async function recoverUnderClaim(
  input: RecoverImageOutputInput,
  claimed: ImageRow,
  kind: RecoverableImageKind,
  output: PaidOutput,
  token: string,
  jobId: string,
  context: Record<string, unknown>,
  sink: DiagnosticSink,
): Promise<RecoverImageOutputResult> {
  const recovered = await recoverPaidOutput({
    workflowId: output.workflowId,
    blobId: output.blobId,
    ...(output.provider === "wiro" ? { wiro: { imageId: output.imageId, ownerId: input.ownerId } } : {}),
    shape: recordedShapeRequest(claimed.meta, kind === "entity" && claimed.entityKind === "location"
      ? { task: "location", targetRatio: 1.5, expectedAspect: null }
      : LANE_SHAPES[kind]),
    sink,
    ...(input.reportProviderOutcome === undefined ? {} : { reportProviderOutcome: input.reportProviderOutcome }),
  });
  if (!recovered.ok) {
    if (recovered.permanent) {
      const withdrawn = await endClaim(claimed.id, input.ownerId, token, jobId, "withdrawn", {
        code: IMAGE_OUTPUT_EXPIRED,
        error: null,
      });
      sink.push(
        diag("warn", IMAGE_OUTPUT_EXPIRED, "a failed image's paid output can never be recovered; its recovery offer is withdrawn", {
          path: SCOPE,
          context: { ...context, withdrawn, error: recovered.error.slice(0, 300) },
        }),
      );
      return { status: "expired" };
    }
    reportUnavailable(sink, context, "fetch", recovered.error);
    await endClaim(claimed.id, input.ownerId, token, jobId, "transient", {
      code: IMAGE_OUTPUT_UNAVAILABLE,
      error: null,
    });
    return { status: "unavailable" };
  }

  // Decode/encode and disk IO stay outside the database/advisory locks. This
  // attempt alone owns the staging path and compensates only that path.
  const staged = await stageWebp(absoluteImagePath(claimed), recovered.shaped.image);
  try {
    const installed = await installRecovered(
      claimed,
      kind,
      input.ownerId,
      token,
      jobId,
      output,
      recovered.shaped,
      staged,
    );
    if (installed.status === "recovered") {
      if (output.provider === "wiro") await cleanupImageProviderTasks(output.imageId);
      sink.push(
        diag("info", IMAGE_OUTPUT_RECOVERED, "a failed image's paid output was recovered onto its own row, with no new render", {
          path: SCOPE,
          context,
        }),
      );
      return { status: "recovered", image: installed.image };
    }
    if (installed.status === "quota") {
      await endClaim(claimed.id, input.ownerId, token, jobId, "transient", {
        code: "storage_quota_exceeded",
        error: null,
      });
      return { status: "quota", quota: installed.quota };
    }
  } finally {
    await discardRecoveryStage(staged, claimed.id);
  }

  // The claim was lost while the bytes were in flight. Answer for the row as it
  // reads now: gone, landed after all, or held by another recovery.
  await endClaim(claimed.id, input.ownerId, token, jobId, "transient", {
    code: IMAGE_OUTPUT_UNAVAILABLE,
    error: null,
  });
  const now = await readOwnedRow(input.imageId, input.ownerId);
  if (now === undefined) return { status: "not_found" };
  if (now.status === "ready") return { status: "recovered", image: now };
  reportUnavailable(sink, context, "claim", "the recovery's claim on the row was lost before it could install");
  return { status: now.status === "pending" ? "busy" : "unavailable" };
}

/**
 * Take a failed row for one recovery: `failed → pending` with a fresh render
 * lease and this run's claim token, guarded in its own WHERE on the owner, a
 * kind recovered in place, `failed`, the same workflow and output ids, and no
 * withdrawal stamp. The row's other keys — `error` and `failedAt` included —
 * stay as they were. The heartbeat-live job row and the image transition commit
 * together; a full owner cap or a moved row commits neither.
 */
type ClaimRowResult =
  | { readonly ok: true; readonly row: ImageRow; readonly jobId: string }
  | { readonly ok: false; readonly status: "moved" }
  | { readonly ok: false; readonly status: "job_cap"; readonly active: number; readonly limit: number };

async function claimRow(
  ownerId: string,
  kind: RecoverableImageKind,
  output: PaidOutput,
  token: string,
  now: Date,
): Promise<ClaimRowResult> {
  return db().transaction(async (tx): Promise<ClaimRowResult> => {
    const jobId = newId();
    const slot = await claimOwnerJobSlot(tx, {
      id: jobId,
      ownerId,
      type: RECOVERY_JOB_TYPES[kind],
      chatId: null,
      payload: { imageId: output.imageId, recoveryClaim: token, recovery: true },
    }, {
      // If the row's render lease was reclaimed while its recovery job still
      // beats, converge on that job and refuse this attempt instead of replacing
      // its image token. This is what keeps one recovery per image when the
      // sweep reclaims an image between a confirmed job beat and its image beat.
      existing: async () => {
        const [live] = await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(and(
            eq(jobs.ownerId, ownerId),
            inArray(jobs.type, [...RECOVERY_JOB_TYPE_VALUES]),
            eq(jobs.status, "running"),
            gt(jobs.heartbeatAt, new Date(Date.now() - JOB_STALE_MS)),
            sql`(${jobs.payload} ->> 'imageId') = ${output.imageId}`,
            sql`(${jobs.payload} ->> 'recovery') = 'true'`,
          ))
          .limit(1);
        return live?.id ?? null;
      },
    });
    if (!slot.ok) return { ok: false, status: "job_cap", active: slot.active, limit: slot.limit };
    if (!slot.inserted) return { ok: false, status: "moved" };

    const [row] = await tx
      .update(images)
      .set({
        status: "pending",
        meta: mergeMetaSql({ [RENDER_LEASE_META_KEY]: now.getTime(), [RECOVERY_CLAIM_META_KEY]: token }),
      })
      .where(and(
        eq(images.id, output.imageId),
        eq(images.ownerId, ownerId),
        eq(images.kind, kind),
        eq(images.status, "failed"),
        output.provider === "wiro"
          ? sql`(${images.meta} -> ${WIRO_OUTPUT_OFFER_KEY}::text) = 'true'::jsonb`
          : and(sql`(${images.meta} -> 'render' ->> 'predictionId') = ${output.workflowId}`,
            sql`(${images.meta} -> 'render' ->> 'undeliveredOutputId') = ${output.blobId}`),
        sql`coalesce(jsonb_typeof(${images.meta} -> ${PAID_OUTPUT_UNAVAILABLE_KEY}::text), 'null') = 'null'`,
      ))
      .returning();
    if (row !== undefined) return { ok: true, row, jobId: slot.jobId };

    // The guarded image claim lost its race. This transaction must leave no
    // active job behind for work it did not own.
    await tx.delete(jobs).where(eq(jobs.id, slot.jobId));
    return { ok: false, status: "moved" };
  });
}

/**
 * The guard every write that ends a claim carries: the row still names this
 * run's token, and is `pending` — or `failed`, when the sweep reclaimed it under
 * this run because its lease went quiet. A second recovery's claim replaces the
 * token, so this run can never end, or install over, another run's claim.
 */
function heldBy(token: string): SQL | undefined {
  return and(
    inArray(images.status, ["pending", "failed"]),
    sql`(${images.meta} ->> ${RECOVERY_CLAIM_META_KEY}::text) = ${token}`,
  );
}

function rowHeldBy(row: ImageRow, token: string): boolean {
  return (row.status === "pending" || row.status === "failed") &&
    imageMeta(row.meta)[RECOVERY_CLAIM_META_KEY] === token;
}

/** The keys a recovered row never carries: a failure, a lease, a withdrawn offer, and a claim. */
const INSTALL_RETIRED_META_KEYS = [...READY_RETIRED_META_KEYS, PAID_OUTPUT_UNAVAILABLE_KEY, RECOVERY_CLAIM_META_KEY] as const;

/**
 * Install the recovered output: `→ ready` with its byte count, the recovered
 * meta (`recoveredOutputMeta`, in place, so no `recoveredFrom.imageId`) and the
 * file facts the write recorded — the file facts win a key collision, exactly
 * as `saveImageBuffer` lets them. Merged in SQL over the row as it reads now.
 * The owner storage lock serializes the exact encoded-byte decision with every
 * ordinary visible image save. The image token and a non-stale running job are
 * both locked and re-checked before the staged file is promoted. Success settles
 * the image and job in the same database transaction around that promotion.
 */
type InstallRecoveredResult =
  | { readonly status: "recovered"; readonly image: ImageRow }
  | { readonly status: "quota"; readonly quota: ImageStorageQuotaDecision }
  | { readonly status: "lost" };

async function installRecovered(
  claimed: ImageRow,
  kind: RecoverableImageKind,
  ownerId: string,
  token: string,
  jobId: string,
  output: PaidOutput,
  shaped: ShapedProviderOutput,
  staged: StagedImageInfo,
): Promise<InstallRecoveredResult> {
  return db().transaction(async (tx): Promise<InstallRecoveredResult> => {
    const admission = await lockImageStorageInstall(tx, ownerId, claimed.id, staged.bytes);
    if (admission.status === "missing" || !rowHeldBy(admission.row, token)) return { status: "lost" };

    const now = new Date();
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(
        eq(jobs.id, jobId),
        eq(jobs.ownerId, ownerId),
        eq(jobs.type, RECOVERY_JOB_TYPES[kind]),
        eq(jobs.status, "running"),
        gt(jobs.heartbeatAt, new Date(now.getTime() - JOB_STALE_MS)),
        sql`(${jobs.payload} ->> 'imageId') = ${claimed.id}`,
        sql`(${jobs.payload} ->> 'recoveryClaim') = ${token}`,
      ))
      .limit(1)
      .for("update");
    if (job === undefined) return { status: "lost" };
    if (admission.status === "quota") return { status: "quota", quota: admission.quota };

    const claimedMeta = Object.fromEntries(
      Object.entries(imageMeta(admission.row.meta)).filter(([key]) => key !== RECOVERY_CLAIM_META_KEY),
    );
    const patch = {
      ...recoveredOutputMeta(claimedMeta, { workflowId: output.workflowId, blobId: output.blobId }, shaped),
      width: staged.width,
      height: staged.height,
      bytes: staged.bytes,
    };
    if (kind === "entity" && !(await linkTrackedEntityImage(tx, admission.row, true))) return { status: "lost" };
    if (kind === "chat_place") {
      if (!(await publishChatPlace(tx, admission.row))) {
        await markChatReferenceStale(tx, admission.row);
        return { status: "lost" };
      }
      await markChatReferencePublished(tx, admission.row);
    }
    if (kind === "chat_look") {
      if (!(await currentChatLook(tx, admission.row))) {
        await markChatReferenceStale(tx, admission.row);
        return { status: "lost" };
      }
      await markChatReferencePublished(tx, admission.row);
    }
    await promoteStagedWebp(staged);
    const [row] = await tx
      .update(images)
      .set({ status: "ready", bytes: staged.bytes, meta: mergeMetaSql(patch, INSTALL_RETIRED_META_KEYS) })
      .where(and(eq(images.id, claimed.id), eq(images.ownerId, ownerId), heldBy(token)))
      .returning();
    if (row === undefined) throw new Error("locked recovery claim changed during storage install");

    const settled = await tx
      .update(jobs)
      .set({
        status: "done",
        finishedAt: now,
        payload: sql`${jobs.payload} || ${JSON.stringify({ recovered: true, imageId: claimed.id })}::jsonb`,
      })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "running")))
      .returning({ id: jobs.id });
    if (settled.length === 0) throw new Error("locked recovery job changed during storage install");
    return { status: "recovered", image: row };
  });
}

/**
 * Give a claimed row back as `failed`: the lease and the claim retired, and —
 * for a permanent answer — the offer withdrawn with `recoveryUnavailableAt`.
 * The row's `error` and `failedAt` are untouched, so retention's clock does not
 * move. Best-effort: a row this cannot give back stops being beaten and the
 * sweep reclaims it within `JOB_STALE_MS`, keeping its offer. True when this
 * run's claim took the write.
 */
async function endClaim(
  imageId: string,
  ownerId: string,
  token: string,
  jobId: string,
  end: "transient" | "withdrawn",
  settlement: { readonly code: string; readonly error: string | null },
): Promise<boolean> {
  try {
    return await db().transaction(async (tx) => {
      const now = new Date();
      const ended = await tx
        .update(images)
        .set({
          status: "failed",
          meta: mergeMetaSql(
            end === "withdrawn" ? { [PAID_OUTPUT_UNAVAILABLE_KEY]: now.toISOString() } : {},
            [RENDER_LEASE_META_KEY, RECOVERY_CLAIM_META_KEY],
          ),
        })
        .where(and(eq(images.id, imageId), eq(images.ownerId, ownerId), heldBy(token)))
        .returning({ id: images.id });
      await tx
        .update(jobs)
        .set({
          status: settlement.error === null ? "done" : "failed",
          finishedAt: now,
          payload: sql`${jobs.payload} || ${JSON.stringify({ recovered: false, code: settlement.code, imageId })}::jsonb`,
          ...(settlement.error === null ? {} : { error: settlement.error.slice(0, 500) }),
        })
        .where(and(eq(jobs.id, jobId), eq(jobs.ownerId, ownerId), eq(jobs.status, "running")));
      return ended.length > 0;
    });
  } catch (error) {
    log.warn("images", "a recovery's image and job claims could not be settled; their leases lapse", {
      imageId,
      jobId,
      error: errorText(error),
    });
    return false;
  }
}

/**
 * Stop charging capacity when the source row proves this run no longer owns
 * the image. Guard every identity field: a later recovery's job is unrelated,
 * and a concurrent normal settlement wins by moving this job out of `running`.
 * Failure is harmless after the heartbeat has stopped; the row then lapses.
 */
async function settleLostRecoveryJob(jobId: string, ownerId: string, imageId: string, token: string): Promise<void> {
  try {
    await db()
      .update(jobs)
      .set({
        status: "done",
        finishedAt: new Date(),
        payload: sql`${jobs.payload} || ${JSON.stringify({
          recovered: false,
          code: IMAGE_OUTPUT_UNAVAILABLE,
          imageId,
        })}::jsonb`,
      })
      .where(and(
        eq(jobs.id, jobId),
        eq(jobs.ownerId, ownerId),
        eq(jobs.status, "running"),
        sql`(${jobs.payload} ->> 'imageId') = ${imageId}`,
        sql`(${jobs.payload} ->> 'recoveryClaim') = ${token}`,
      ));
  } catch (error) {
    log.warn("images", "a recovery job whose image authority was lost could not be settled; it lapses", {
      imageId,
      jobId,
      error: errorText(error),
    });
  }
}

/**
 * Keep the durable job and image claim live as one job-authoritative heartbeat.
 * A matching job row must accept its renewal before the image lease may move.
 * If that write matches nothing or throws, this timer stops: a provider fetch
 * may still be hung, but its image can no longer remain permanently `busy`
 * after the durable work owner has gone stale or disappeared.
 *
 * A zero-row image renewal is ambiguous, so it is resolved from the source: a
 * `failed` row still bearing this token is the sweep's reclaim and deliberately
 * remains installable; every other current state stops the heartbeat and
 * releases only this run's job. A failed source read stops future renewals and
 * lets the job lapse instead of guessing about image authority.
 */
function beatRecoveryClaim(jobId: string, ownerId: string, imageId: string, token: string): () => void {
  let stopped = false;
  let beating = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = (): void => {
    stopped = true;
    if (timer !== null) clearInterval(timer);
  };
  const beat = async (): Promise<void> => {
    if (stopped || beating) return;
    beating = true;
    try {
      const now = new Date();
      const renewed = await db()
        .update(jobs)
        .set({ heartbeatAt: now })
        .where(and(
          eq(jobs.id, jobId),
          eq(jobs.ownerId, ownerId),
          eq(jobs.status, "running"),
          sql`(${jobs.payload} ->> 'imageId') = ${imageId}`,
          sql`(${jobs.payload} ->> 'recoveryClaim') = ${token}`,
        ))
        .returning({ id: jobs.id });
      if (renewed.length === 0) {
        stop();
        return;
      }
      if (stopped) return;
      const imageRenewed = await db()
        .update(images)
        .set({ meta: mergeMetaSql({ [RENDER_LEASE_META_KEY]: now.getTime() }) })
        .where(and(
          eq(images.id, imageId),
          eq(images.ownerId, ownerId),
          eq(images.status, "pending"),
          sql`(${images.meta} ->> ${RECOVERY_CLAIM_META_KEY}::text) = ${token}`,
        ))
        .returning({ id: images.id });
      if (imageRenewed.length > 0 || stopped) return;

      const [current] = await db()
        .select({ status: images.status, meta: images.meta })
        .from(images)
        .where(and(eq(images.id, imageId), eq(images.ownerId, ownerId)))
        .limit(1);
      if (stopped) return;
      if (current?.status === "failed" && imageMeta(current.meta)[RECOVERY_CLAIM_META_KEY] === token) return;

      stop();
      await settleLostRecoveryJob(jobId, ownerId, imageId, token);
    } catch {
      stop();
    } finally {
      beating = false;
    }
  };
  const scheduled = setInterval(() => void beat(), JOB_HEARTBEAT_INTERVAL_MS);
  timer = scheduled;
  scheduled.unref?.();
  return stop;
}

/** Attempt-scoped compensation; a later canonical file is never touched. */
async function discardRecoveryStage(staged: StagedImageInfo, imageId: string): Promise<void> {
  try {
    await discardStagedWebp(staged);
  } catch (error) {
    log.warn("images", "a recovery's staging cleanup failed; the sweep will collect it", {
      imageId,
      error: errorText(error),
    });
  }
}

/** The offer stands; this attempt did not recover it. */
function reportUnavailable(
  sink: DiagnosticSink,
  context: Record<string, unknown>,
  stage: "fetch" | "claim" | "error",
  error: string,
): void {
  sink.push(
    diag("warn", IMAGE_OUTPUT_UNAVAILABLE, "a failed image's paid output could not be recovered this time; its recovery offer stands", {
      path: SCOPE,
      context: { ...context, stage, error: error.slice(0, 300) },
    }),
  );
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
