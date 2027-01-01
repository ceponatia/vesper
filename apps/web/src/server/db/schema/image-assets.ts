import { boolean, index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { sceneReferenceSources, sceneVisualReferenceKinds } from "@vesper/image-system";
import { users } from "./accounts";
import { characterChats } from "./chat";
import { id, createdAt } from "./columns";

export const images = pgTable(
  "images",
  {
    id: id(),
    ownerId: text("owner_id").notNull().references(() => users.id),
    // `chat_upload`: a player-attached chat photo — input-only
    // (never an identity anchor or edit reference), Gallery-hidden, hard-deleted with its
    // message/conversation (unlike scenes, which SET NULL and survive). The drizzle enum is
    // type-level only, so adding a kind is never a migration.
    // `chat_look` / `chat_place`: a conversation's cached
    // render anchors — the outfit-true identity variant and the current place's establishing
    // shot. Chat-keyed, Gallery-hidden (kind-filtered queries), hard-deleted with the chat.
    // `identity_face_crop`: the hidden face crop an
    // identity pack derives from the character's canonical portrait — an internal render
    // input, never a user-visible asset. It must be excluded from EVERY listing, clone
    // and cross-owner read; `HIDDEN_IMAGE_KINDS` in `src/server/images/asset-storage.ts` names
    // those surfaces.
    // `identity_trial_output`: a render produced by
    // an admin identity-pack trial cell — operational evidence, never a Gallery asset.
    // Hidden like the face crop (same `HIDDEN_IMAGE_KINDS` surfaces); its owner still
    // reads it through the file route, which is how the blinded review UI displays it.
    // Swept when its trial run is deleted, AND with its character — an image survives
    // its character iff its kind is Gallery-listable, and this one is not, so it goes
    // too (`deleteNonGalleryCharacterImages` in `src/server/images/asset-deletion.ts`).
    // `lab_control` / `lab_output`: the Advanced Image Lab's control fixtures
    // (pose skeleton, depth map, edge map) and
    // its experiment renders. Admin-only operational evidence, never Gallery items —
    // hidden exactly like `identity_trial_output`, and owned solely by the lab module.
    // `generator_output`: an Image
    // Generator run's render — admin bench evidence with no entity/chat association,
    // hidden exactly like `lab_output` and deleted with its run.
    // `reference_view`: one slot of a character's reference view SET — the accepted
    // portrait re-rendered from another angle, in one of two wardrobe states
    // (`character_reference_views`). Hidden exactly like `identity_face_crop`: an
    // owner-reviewed render INPUT, never a Gallery asset, absent from the portrait
    // strip, from clones, from the public file widening and from the storage quota,
    // and deleted with its character. Its owner reads it through the ordinary owner
    // file route, which is how the studio's view grid displays it.
    // `body_reference`: one of a character's (at most two) full-body images
    // (`character_body_references`) — an owner-supplied INPUT to the reference-view
    // build, never a scene reference and never a Gallery asset. Hidden exactly like
    // `reference_view`, deleted with its character, and read by its owner through the
    // owner file route, which is how Portrait Studio's body-image area displays it.
    // item_reference is an owner-only, quota-counted input for one library item.
    kind: text("kind", { enum: ["avatar", "portrait_variant", "scene", "entity", "chat_upload", "chat_look", "chat_place", "identity_face_crop", "identity_trial_output", "lab_control", "lab_output", "generator_output", "reference_view", "body_reference", "item_reference"] }).notNull(),
    entityKind: text("entity_kind", { enum: ["character", "location", "item", "world"] }),
    entityId: text("entity_id"),
    /**
     * The conversation a chat scene was rendered for: scopes the scene
     * list/scrub per chat instead of character-wide.
     * SET NULL so deleting a chat keeps the asset in the Gallery. Null on legacy rows
     * and non-chat images.
     */
    chatId: text("chat_id").references(() => characterChats.id, { onDelete: "set null" }),
    /**
     * The assistant message this scene illustrates — the inline-transcript
     * anchor. Plain text, no FK: messages are individually deletable, and a dangling
     * anchor just means the image renders in the strip only. Captured at queue time
     * (newest assistant line for manual renders; the exchange's reply for auto).
     */
    anchorMessageId: text("anchor_message_id"),
    /** Relative to data/, e.g. images/<ownerId>/<imageId>.webp */
    path: text("path").notNull(),
    /**
     * Encoded size of the stored webp. `writeWebpAtomic`
     * already reported this into `meta.bytes`; promoting it to a column makes the
     * per-owner storage quota a `SUM(bytes)` over an indexed column rather than a JSONB
     * scan. Deliberately **derived, never a counter** — every delete path reclaims quota
     * for free, and no decrement can be forgotten. 0 on a pending or failed row.
     */
    bytes: integer("bytes").notNull().default(0),
    prompt: text("prompt").notNull().default(""),
    sourceImageId: text("source_image_id"),
    status: text("status", { enum: ["pending", "ready", "failed"] }).notNull().default("pending"),
    /** Owner's Gallery favorite flag. */
    favorite: boolean("favorite").notNull().default(false),
    meta: jsonb("meta").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index("images_owner_idx").on(t.ownerId),
    index("images_entity_idx").on(t.entityKind, t.entityId),
    index("images_chat_idx").on(t.chatId),
  ],
);

/** Server-only provider receipts. A local asset deletion must not erase cleanup evidence. */
export const imageProviderTasks = pgTable(
  "image_provider_tasks",
  {
    imageId: text("image_id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    provider: text("provider", { enum: ["wiro"] }).notNull(),
    taskId: text("task_id").notNull(),
    token: text("token").notNull(),
    // A recovered reference view may be stored on a replacement asset.
    importedImageId: text("imported_image_id"),
    nextCleanupAt: timestamp("next_cleanup_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("image_provider_tasks_cleanup_idx").on(t.nextCleanupAt)],
);

/**
 * What a scene image featured / was anchored on — one row per reference.
 * The queryable source of truth that replaced the
 * old `images.meta.references` JSONB: app-wide metrics ("which scenes used this
 * character / location / portrait") become a table query. `entity_id` is the
 * library character/location id (null for non-entity roles); `image_id` is the
 * actual reference asset fed to a provider (null when the ref was textual-only);
 * `source` is the asset's provenance (null = unknown, e.g. backfilled rows).
 * FK-cascade on the scene image so every image-delete path cleans these up.
 */
export const imageReferences = pgTable(
  "image_references",
  {
    id: id(),
    sceneImageId: text("scene_image_id")
      .notNull()
      .references(() => images.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: sceneVisualReferenceKinds }).notNull(),
    entityId: text("entity_id"),
    role: text("role"),
    source: text("source", { enum: sceneReferenceSources }),
    imageId: text("image_id"),
    name: text("name").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    index("image_references_scene_idx").on(t.sceneImageId),
    index("image_references_entity_idx").on(t.kind, t.entityId),
  ],
);
