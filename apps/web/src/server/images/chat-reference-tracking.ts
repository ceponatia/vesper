import { createHash } from "node:crypto";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { log } from "@/server/log";
import { db, images } from "../db";
import { createImageAsset, imageMeta, mergeMetaSql, readImageBytes, type CreateImageAssetOptions, type ImageRow, type ImageRowTransaction } from "./asset-storage";
import { cleanupImageProviderTasks, linkImportedProviderTask, WIRO_OUTPUT_OFFER_KEY, WIRO_SUBMISSION_STARTED } from "./image-provider-tasks";
import { PAID_OUTPUT_UNAVAILABLE_KEY, paidOutputOffer } from "./paid-output";

export const CHAT_REFERENCE_KEY = "chatReferenceRequestKey";
export const CHAT_REFERENCE_PUBLISHED = "chatReferencePublished";
export const CHAT_REFERENCE_NOT_SENT = "chatReferenceNotSent";
const CHAT_REFERENCE_UNPUBLISHED_STALE = "chatReferenceUnpublishedStale";

export function isChatReference(kind: ImageRow["kind"]): kind is "chat_look" | "chat_place" {
  return kind === "chat_look" || kind === "chat_place";
}

/** Legacy anchors remain visible; tracked rows need an authority-checked publication. */
export function visibleChatReference() {
  return or(sql`${images.meta}->>${CHAT_REFERENCE_KEY}::text IS NULL`,
    sql`${images.meta}->>${CHAT_REFERENCE_PUBLISHED}::text = 'true'`);
}

/** Inputs, not endpoint choice, define the retry boundary. */
export function chatReferenceKey(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** The same transaction that publishes a tracked row grants provider cleanup authority. */
export async function markChatReferencePublished(tx: ImageRowTransaction, asset: ImageRow): Promise<void> {
  await tx.update(images).set({ meta: mergeMetaSql({ [CHAT_REFERENCE_PUBLISHED]: true }, [CHAT_REFERENCE_UNPUBLISHED_STALE]) })
    .where(and(eq(images.id, asset.id), eq(images.ownerId, asset.ownerId)));
  await linkImportedProviderTask(tx, asset.id, asset.ownerId, asset.id);
}

export async function markChatReferenceStale(tx: ImageRowTransaction, asset: ImageRow): Promise<void> {
  await tx.update(images).set({ meta: mergeMetaSql({ [CHAT_REFERENCE_UNPUBLISHED_STALE]: true }) })
    .where(and(eq(images.id, asset.id), eq(images.ownerId, asset.ownerId)));
}

export async function publishReadyChatReference(
  original: ImageRow,
  publish: (tx: ImageRowTransaction, asset: ImageRow) => Promise<boolean>,
): Promise<boolean> {
  try {
    if (original.bytes <= 0 || (await readImageBytes(original))?.length !== original.bytes) return false;
    const published = await db().transaction(async (tx) => {
      const [asset] = await tx.select().from(images).where(and(
        eq(images.id, original.id), eq(images.ownerId, original.ownerId), eq(images.status, "ready"),
      )).limit(1).for("update");
      if (!asset || asset.bytes !== original.bytes) return false;
      if (imageMeta(asset.meta)[CHAT_REFERENCE_PUBLISHED] === true) return true;
      if (!(await publish(tx, asset))) {
        await markChatReferenceStale(tx, asset);
        return false;
      }
      await markChatReferencePublished(tx, asset);
      return true;
    });
    if (published) await cleanupImageProviderTasks(original.id);
    return published;
  } catch {
    // Unlinked ready bytes can be retried locally without another submission.
    log.warn("images", "Chat reference publication is pending", { imageId: original.id });
    return false;
  }
}

/** Retention must not reopen an unresolved exact Wiro request after a process restart. */
export function unretirableChatReference() {
  return and(inArray(images.kind, ["chat_look", "chat_place"]),
    sql`${images.meta}->>${CHAT_REFERENCE_KEY}::text IS NOT NULL`,
    sql`(${images.meta}->>${WIRO_SUBMISSION_STARTED}::text = 'true') IS TRUE`,
    sql`${images.meta}->>${CHAT_REFERENCE_NOT_SENT}::text IS DISTINCT FROM 'true'`,
    or(sql`${images.meta}->>${CHAT_REFERENCE_PUBLISHED}::text IS DISTINCT FROM 'true'`,
      sql`${images.meta}->>${WIRO_OUTPUT_OFFER_KEY}::text = 'true'`),
    sql`${images.meta}->>${PAID_OUTPUT_UNAVAILABLE_KEY}::text IS NULL`);
}

/** Scenes may kick a read-only retry for prior work; they never queue a fresh look here. */
export async function lookCharactersWithRetryableReference(ownerId: string, chatId: string, characterIds: string[]): Promise<string[]> {
  if (characterIds.length === 0) return [];
  const found = await db().selectDistinct({ id: images.entityId }).from(images).where(and(
    eq(images.ownerId, ownerId), eq(images.chatId, chatId), eq(images.kind, "chat_look"),
    inArray(images.entityId, characterIds), sql`${images.meta}->>${CHAT_REFERENCE_KEY}::text IS NOT NULL`,
    sql`${images.meta}->>${CHAT_REFERENCE_UNPUBLISHED_STALE}::text IS DISTINCT FROM 'true'`,
    or(and(eq(images.status, "ready"), sql`${images.meta}->>${CHAT_REFERENCE_PUBLISHED}::text IS DISTINCT FROM 'true'`),
      and(eq(images.status, "failed"), sql`${images.meta}->>${WIRO_OUTPUT_OFFER_KEY}::text = 'true'`,
        sql`${images.meta}->>${PAID_OUTPUT_UNAVAILABLE_KEY}::text IS NULL`)),
  ));
  return found.flatMap(({ id }) => id === null ? [] : [id]);
}

type Request = CreateImageAssetOptions & {
  chatId: string;
  kind: "chat_look" | "chat_place";
};

type Admission = { kind: "stale" } | { kind: "prior" | "reserved"; asset: ImageRow };

/** A tiny transactional reservation; planning, downloads and provider I/O stay outside the lock. */
export async function reserveChatReference(
  request: Request,
  key: string,
  isCurrent: (tx: ImageRowTransaction) => Promise<boolean>,
  mayReserve = true,
): Promise<Admission> {
  return db().transaction(async (tx): Promise<Admission> => {
    const lock = `chat_reference:${request.ownerId}:${request.chatId}:${request.kind}:${key}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    if (!(await isCurrent(tx))) return { kind: "stale" };
    const [prior] = await tx.select().from(images).where(and(
      eq(images.ownerId, request.ownerId), eq(images.chatId, request.chatId), eq(images.kind, request.kind),
      sql`${images.meta}->>${CHAT_REFERENCE_KEY}::text = ${key}`,
    )).orderBy(desc(images.createdAt), desc(images.id)).limit(1);
    if (prior) {
      const meta = imageMeta(prior.meta);
      const offer = paidOutputOffer(prior);
      if (prior.status === "pending" || prior.status === "ready" || (offer.state === "on_offer" && offer.output.provider === "wiro") ||
          (meta[WIRO_SUBMISSION_STARTED] === true && meta[CHAT_REFERENCE_NOT_SENT] !== true &&
            meta[CHAT_REFERENCE_PUBLISHED] !== true && offer.state !== "withdrawn")) {
        return { kind: "prior", asset: prior };
      }
    }
    if (!mayReserve) return { kind: "stale" };
    const asset = await createImageAsset({ ...request, meta: { ...request.meta, [CHAT_REFERENCE_KEY]: key } }, tx);
    return { kind: "reserved", asset };
  });
}
