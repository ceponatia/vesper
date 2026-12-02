import {
  imageNegativePackManifestSchema,
  imagePositivePackManifestSchema,
  imagePromptPackContentHash,
  registerImageNegativePack,
  registerImagePositivePack,
  registerImagePromptBinding,
  type ImageNegativePackVersion,
  type ImagePositivePackVersion,
  type ImagePromptEvidence,
} from "@vesper/image-system/authoring";
import type { CharacterAppearanceAspect } from "@/contracts/images/character-adapter";

/**
 * The seeded packs and bindings for `qwen/qwen-image-edit-2511` — version 1 of
 * each channel, and the bindings for its three character edit lanes: variant,
 * scene and chat-look (issue #256). The scene lane carries a row for every scene
 * profile key the catalog offers rather than only its own, because the
 * intimate-scene route arrives here under the key the picker resolved (issue
 * #457) — see {@link EDIT_LANES}.
 *
 * CODE-owned exactly like the `packs-qwen-2512` seed in `@vesper/image-system`:
 * a pack that lives in code is its own known active version, its content hash
 * is computed the same way a stored row's would be, and moving it into a table
 * later is a migration that must reproduce the same hash.
 *
 * App-side rather than in the package because these are Vesper's own character
 * lanes rather than endpoint-level behavior: registration happens where this
 * module is imported, which is the shared prompt-program seam
 * (`character-prompt-program.ts`) that both the production compile and the
 * shadow resolve through.
 *
 * `chat-place` is DELIBERATELY absent: it is the one identity-free lane in the
 * chat set, it keeps its legacy prompt path, and binding it is deferred until
 * somebody decides it should ride the entity-style pipeline instead.
 */

const MODEL_SLUG = "qwen/qwen-image-edit-2511";
const DIALECT_ID = "qwen_2511_delta_edit" as const;

/**
 * The appearance aspects this dialect's identity reference is authoritative
 * for (issue #450, docs/images/character-prompts.md §Identity on a
 * reference-anchored render): the reference shows the face, the skin tone and
 * the apparent age pixel-perfect, so a render that already sends one need not
 * restate those facts in text. Hair, build, wardrobe and pose stay
 * text-authoritative — this dialect's own identity-lock preserve clauses
 * (`QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK` and its grouped/multi siblings,
 * the image-system model adapters) never claim them, and dropping them would remove
 * instructions the render contract deliberately expects. Declared here,
 * beside this endpoint's other reviewed evidence, rather than in the seam that
 * applies it (`character-prompt-program.ts`) or in `ImageModelAdapter`, which
 * owns provider transport fields and no Vesper attribute vocabulary.
 */
export const QWEN_2511_REFERENCE_AUTHORITY_ASPECTS: ReadonlySet<CharacterAppearanceAspect> = new Set([
  "face",
  "skin_tone",
  "apparent_age",
]);

/**
 * The aspects this dialect's identity reference is authoritative for when the
 * reference's own APPEARANCE REVISION says it depicts the very appearance this
 * render is drawing (issue #551, docs/images/character-prompts.md §Identity on a
 * reference-anchored render).
 *
 * The set above is the honest answer for a photograph of unknown age: hair and
 * build are exactly the facts that move between a portrait and today, so text
 * has to own them. That reasoning stops applying the moment the reference is
 * provably current — a chat look minted from this render's own cut carries
 * today's hair and today's build pixel-perfect — and on an instruction editor
 * restating them then is not protection but an instruction to repaint surfaces
 * the model should be copying, with nothing in the prompt to tell a reminder
 * from an override.
 *
 * Face, skin tone and apparent age are unchanged members: a current reference
 * is authoritative for MORE than an old one, never for less. Wardrobe and pose
 * stay text-owned at every revision, because they are what the edit is asking
 * to change.
 *
 * The two sets are declared as data rather than derived from one another —
 * nothing adds hair and build to the base set on its own — so a dialect that
 * has not reviewed this extension cannot inherit it, and promoting a finding
 * about either set stays one edit in one place.
 */
export const QWEN_2511_CURRENT_LOOK_AUTHORITY_ASPECTS: ReadonlySet<CharacterAppearanceAspect> = new Set([
  "face",
  "skin_tone",
  "apparent_age",
  "hair",
  "build",
]);

/**
 * What is known about this endpoint, from Vesper's own probe and review
 * (docs/image-models/models/qwen-image-edit-2511.md). Both entries are endpoint
 * facts rather than wording findings — v1 makes no wording claim to evidence.
 */
const EVIDENCE: readonly ImagePromptEvidence[] = [
  {
    id: "E-QWEN2511-1",
    sourceType: "official_endpoint",
    reviewedAt: "2026-08-05",
    modelSlug: MODEL_SLUG,
    versionId: "a0670a7f47d5975347c105b6ce71456c4377d511993975988127dee03ca6c729",
    claim:
      "The probed 2511 schema exposes no negative prompt and no numeric edit-strength control; no dedicated negative field exists on this endpoint.",
    confidence: "authoritative",
  },
  {
    id: "E-QWEN2511-2",
    sourceType: "official_endpoint",
    reviewedAt: "2026-08-05",
    modelSlug: MODEL_SLUG,
    claim:
      "Reviewed identity preservation is a relative rating, not a promise of exact likeness: faces can stay similar while losing recognizable structure, so identity continuity is judged from output.",
    confidence: "authoritative",
  },
];

// ---------------------------------------------------------------------------
// Positive pack
// ---------------------------------------------------------------------------

/**
 * Nothing suppressed, nothing re-prioritized, and — unlike the 2512 generation
 * pack — NO rendering intent either. An instruction edit's whole contract is
 * the delta plus the derived preserve set; style descriptors the operation
 * never asked for would tell the model to repaint surfaces the edit must leave
 * alone. Version 1's entire content is "this endpoint speaks the delta-edit
 * dialect"; everything else is world truth compiled straight through, which is
 * the baseline the first character trial measures against.
 */
const positiveManifest = imagePositivePackManifestSchema.parse({
  version: 1,
  suppressedConcepts: [],
  priorityAdjustments: {},
  wordingVariant: "default",
  renderingIntent: [],
});

export const qwenImageEdit2511PositivePack: ImagePositivePackVersion = {
  id: "pack-qwen-2511-positive-v1",
  packId: "pack-qwen-2511-positive",
  channel: "positive",
  slug: "qwen-2511-delta-edit",
  version: 1,
  dialectId: DIALECT_ID,
  manifest: positiveManifest,
  contentHash: imagePromptPackContentHash(positiveManifest),
  status: "active",
  evidence: EVIDENCE.filter((entry) => entry.id === "E-QWEN2511-2"),
  supersedesVersionId: null,
};

/**
 * The chat-look lane's positive pack: the shared v1 above with the two
 * concepts a CACHE-KEYED anchor may not state suppressed.
 *
 * The look anchor is minted once and reused under `chatLookKey` (worn item
 * ids, an overlay string the wardrobe resolve leaves empty, the coverage
 * fingerprint, appearance overlays, the garment fingerprint, the hair-occlusion
 * band) until that key moves. The
 * committed cut it compiles from carries more than the key hashes — the
 * current layer (body-surface wetness, garment condition and arrangement,
 * active conditions) and the body-language layer (posture, gaze, hands).
 * Stated, those facts either go stale for a change that never moves the key
 * or bake a transient state — wet hair, a slouch — into the reference every
 * later scene composes from. So for this lane the prompt is a function of the
 * key's inputs alone, and it is a PACK suppression rather than a lane-side
 * filter so the row's `promptProgram.positivePackVersionId` shows which
 * concepts the anchor was compiled without.
 *
 * `subject.current_state` is the concept both the presentation layer
 * (hairstyle, makeup, grooming, nails, cosmetic marks) and the current layer
 * project as, so presentation detail leaves the anchor with them — none of it
 * is key-hashed either, and the scene lane states the current cut over the
 * anchor at render time. Neither concept is ever mandatory (no current-state
 * or body-language kind is a mandatory fact), so the suppression never trips
 * `mandatory_concept_suppressed`; the wardrobe, exposure, hair-concealment,
 * identity, age and morphology bands compile exactly as the shared pack does.
 *
 * Its own pack id, and deliberately only `suppressedConcepts` away from the
 * shared pack: wording variant, priority adjustments and rendering intent stay
 * the endpoint's, so promoting a 2511 wording finding is still one edit per
 * field (`packs-character.test.ts` pins that).
 */
const chatLookPositiveManifest = imagePositivePackManifestSchema.parse({
  ...positiveManifest,
  suppressedConcepts: ["subject.body_language", "subject.current_state"],
});

export const qwenImageEdit2511ChatLookPositivePack: ImagePositivePackVersion = {
  id: "pack-qwen-2511-positive-chat-look-v1",
  packId: "pack-qwen-2511-positive-chat-look",
  channel: "positive",
  slug: "qwen-2511-delta-edit-chat-look",
  version: 1,
  dialectId: DIALECT_ID,
  manifest: chatLookPositiveManifest,
  contentHash: imagePromptPackContentHash(chatLookPositiveManifest),
  status: "active",
  evidence: EVIDENCE.filter((entry) => entry.id === "E-QWEN2511-2"),
  supersedesVersionId: null,
};

// ---------------------------------------------------------------------------
// Negative pack
// ---------------------------------------------------------------------------

/**
 * The same nine blocks the 2512 seed enables, for the same posture: enabled and
 * inert until a guard says otherwise, with the transport the dialect's own
 * business. This endpoint has NO dedicated negative field (E-QWEN2511-1), so
 * eligible constraints travel as preserve/replacement claims or drop with a
 * recorded reason — either way the provenance shows what the render would have
 * excluded.
 *
 * `identity_drift` stays OFF, and on this endpoint that omission is the loud
 * one: 2511 IS the identity-critical editor, which makes the block a live
 * candidate rather than superstition — but the promotion rule holds that a
 * block claims to help only after its own failure-inducing paired-seed trial,
 * and no such trial has run here. Enabling it is that trial's verdict to give.
 *
 * Block-level evidence ids are deliberately empty: the 2512 entries cite that
 * endpoint's model card, no 2511-specific block evidence exists yet, and the
 * per-block trials (C–I) are per-endpoint by ruling — their fixtures are
 * neutral, their arms are not.
 */
const negativeManifest = imageNegativePackManifestSchema.parse({
  version: 1,
  enabledBlockIds: [
    "generated_text_artifacts",
    "watermark_and_signature",
    "photoreal_surface_artifacts",
    "anatomy_duplication",
    "hand_artifacts",
    "single_subject_integrity",
    "composition_artifacts",
    "background_clutter",
    "style_exclusions",
  ],
  priorityOverrides: {},
  evidenceIds: {},
  wordingVariant: "default",
});

export const qwenImageEdit2511NegativePack: ImageNegativePackVersion = {
  id: "pack-qwen-2511-negative-v1",
  packId: "pack-qwen-2511-negative",
  channel: "negative",
  slug: "qwen-2511-guarded",
  version: 1,
  dialectId: DIALECT_ID,
  manifest: negativeManifest,
  contentHash: imagePromptPackContentHash(negativeManifest),
  status: "active",
  evidence: EVIDENCE,
  supersedesVersionId: null,
};

// ---------------------------------------------------------------------------
// Bindings
// ---------------------------------------------------------------------------

/**
 * The three character edit lanes and the profile keys each can arrive under,
 * every row pinning the same negative pack and — the chat-look row aside, see
 * {@link POSITIVE_PACK_BY_BINDING} — the same positive pack; all `active` since
 * the #256 cutover (owner ruling 2026-09-01).
 *
 * They were registered as `candidate` while the rollout was staged behind
 * accumulated shadow evidence. That sequence is retired: shadowing is optional
 * debugging help rather than a release gate, so a lane is cut over by being
 * WIRED — the route resolves the active binding, compiles the digest and sends
 * the compiled prompt — and the status simply says which pack pair production
 * runs. A promotion by itself was never the cutover, and now there is no
 * promotion step left to mistake for one.
 *
 * The pack VERSIONS were already `active`, and the reason is unchanged: a
 * pack's status is the promotion state of its DATA, not the rollout state of
 * any lane. The module contract above ("a code-owned pack IS its own known
 * active version until a table exists to promote a different one") is what
 * makes the byte-identical code-fallback rule checkable.
 *
 * Each row still carries its OWN status rather than inheriting one from the
 * loop. These lanes share a model, a dialect and a pack pair and differ only by
 * task and job shape, so a single status applied across the list would make
 * rolling ONE lane back and rolling all of them back the same edit — and
 * rollback is the transition this state model still has to represent.
 */
const EDIT_LANES = [
  ["binding-qwen-2511-variant-v1", "variant-standard", "variant", "instruction_edit", "active"],
  ["binding-qwen-2511-scene-v1", "scene-standard", "scene", "instruction_edit", "active"],
  // The scene chain's bare-prompt rung. It is the same scene on the same
  // profile, described rather than edited, and it states
  // `text_to_image_description` where the two reference rungs state
  // `instruction_edit` — a binding pins one strategy and the compile refuses a
  // mismatched pair, so without this row a scene whose references became
  // unusable would REFUSE instead of degrading, turning a designed fallback into
  // a failed render. Same pack pair deliberately: a scene's look must not change
  // with which rung happened to win.
  ["binding-qwen-2511-scene-t2i-v1", "scene-standard", "scene", "text_to_image_description", "active"],
  // The other three scene keys the profile catalog offers (drizzle 0107):
  // Seedream 4.5's ensemble tier, Seedream 5 Lite's quality tier and Wan 2.7's
  // multi-reference tier. This endpoint has no profile row under any of them,
  // and it does not need one — the intimate-scene route keeps the PICKED scene
  // profile and pairs it with this model, so a chat that picked any of those
  // three arrives here under its own key. Binding resolution runs on the FINAL
  // model, task and profile key, and `unbound` drops the rung, so a missing row
  // here would silently delete the scene from a staged intimate render. Both
  // strategies each, for the same reason `scene-standard` has both: the bare
  // prompt rung states `text_to_image_description`, and a binding pins one
  // strategy.
  ["binding-qwen-2511-scene-ensemble-v1", "ensemble-scene-2k", "scene", "instruction_edit", "active"],
  ["binding-qwen-2511-scene-ensemble-t2i-v1", "ensemble-scene-2k", "scene", "text_to_image_description", "active"],
  ["binding-qwen-2511-scene-quality-v1", "quality-scene-3k", "scene", "instruction_edit", "active"],
  ["binding-qwen-2511-scene-quality-t2i-v1", "quality-scene-3k", "scene", "text_to_image_description", "active"],
  ["binding-qwen-2511-scene-multi-reference-v1", "multi-reference-edit-2k", "scene", "instruction_edit", "active"],
  [
    "binding-qwen-2511-scene-multi-reference-t2i-v1",
    "multi-reference-edit-2k",
    "scene",
    "text_to_image_description",
    "active",
  ],
  ["binding-qwen-2511-chat-look-v1", "chat-look-standard", "chat_look", "instruction_edit", "active"],
] as const;

/**
 * The rows that compile through a positive pack of their own rather than the
 * shared one. A lane earns an entry here only for a concept SUPPRESSION its
 * cache or contract requires; everything else about the pack stays the
 * endpoint's, so an absent entry means the shared pack.
 */
const POSITIVE_PACK_BY_BINDING: Partial<Record<(typeof EDIT_LANES)[number][0], ImagePositivePackVersion>> = {
  "binding-qwen-2511-chat-look-v1": qwenImageEdit2511ChatLookPositivePack,
};

export const qwenImageEdit2511Bindings = EDIT_LANES.map(([id, profileKey, task, promptStrategy, status]) => ({
  id,
  profileKey,
  profileId: null,
  modelId: null,
  modelSlug: MODEL_SLUG,
  versionId: null,
  task,
  promptStrategy,
  promptDialectId: DIALECT_ID,
  positivePackVersionId: (POSITIVE_PACK_BY_BINDING[id] ?? qwenImageEdit2511PositivePack).id,
  negativePackVersionId: qwenImageEdit2511NegativePack.id,
  status,
}));

registerImagePositivePack(qwenImageEdit2511PositivePack);
registerImagePositivePack(qwenImageEdit2511ChatLookPositivePack);
registerImageNegativePack(qwenImageEdit2511NegativePack);
for (const binding of qwenImageEdit2511Bindings) registerImagePromptBinding(binding);
