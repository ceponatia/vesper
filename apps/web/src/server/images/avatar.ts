import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { characters, db, images, items } from "../db";
import { isDemoMode, qualifiedImageModelIdentity } from "../ai";
import { logEvent } from "../events";
import { newId } from "@/lib/ids";
import { runInBatches } from "@/lib/batches";
import { parseOr } from "@/lib/parse";
import { outfitItems, type SceneCameraSpec } from "@/contracts";
import {
  IMAGE_PROMPT_PROGRAM_META_KEY,
  imagePromptProgramProvenanceSchema,
  type ImageSourceRevision,
} from "@vesper/image-system/authoring";
import { IMAGE_TARGET_ASPECT, pinnedImageModelVersion } from "@vesper/image-system/catalog";
import type { ResolvedImageProfile } from "@vesper/image-system";
import { resolveImageProfileForTask } from "./model-profiles";
import { renderAttemptMeta } from "./render-intent";
import { portraitWithoutProviderMeta, runAvatarImage } from "./portrait-image-system";
import { characterProfileSchema, emptyCharacterProfile } from "@/contracts/world/profile";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import { standaloneCharacterReadToken } from "@/contracts/images/subject-digest";
import { IMAGE_ITEM_PROJECTION_OWNER } from "@/contracts/images/world-projection";
import { resolveGarmentVisibility } from "@/contracts/items/visibility";
import { clothingSubtypeLabel, hairOcclusionForItem } from "@/contracts/items/subtypes";
import { braOverridesSchema } from "@/contracts/items/bra-overrides";
import { HAIR_OCCLUSION_NONE, hairOcclusionSchema } from "@/contracts/items/hair-occlusion";
import { ImageProduceError, runImagePipeline } from "./assets";
import type { ImageRow } from "./asset-storage";
import {
  buildCharacterPromptProgram,
  characterPromptTransport,
  characterPromptUnboundRefusal,
  type CharacterPromptProgramResult,
} from "./character-prompt-program";
import { characterPortraitImageOperation } from "@/contracts/images/character-digest";
import { monogramSvg } from "./monogram";
import { type AvatarStyle, type AvatarWardrobeItem, toWornInputs, wardrobeGarmentKey } from "./avatar-wardrobe";
import { type SceneWornItem, wardrobeOutfitSummary } from "./prompts-scene-composer";
import {
  buildStandaloneLaneCut,
  standaloneSubjectPromptCut,
  type StandaloneLaneCutInput,
  type StandaloneSubjectCut,
} from "./standalone-subject-visual";
import {
  avatarReplayEligibility,
  avatarReplayPrecondition,
  type AvatarReplayEligibility,
  type AvatarReplaySourceRow,
} from "./avatar-replay";

/**
 * Explicit retry semantics (issue #248): `new_variation` asks for a fresh
 * sampling attempt (an optional lineage pointer, no seed replay);
 * `same_composition` asks to reuse the source's exact settings, including its
 * seed when the eligibility table (`avatar-replay.ts`) allows it — a
 * reproducibility REQUEST, never a pixel guarantee.
 */
export type AvatarRetryRequest =
  | { readonly mode: "new_variation"; readonly sourceImageId?: string }
  | { readonly mode: "same_composition"; readonly sourceImageId: string };

export interface GenerateAvatarInput {
  characterId: string;
  userId: string;
  style?: AvatarStyle;
  /** Registry model id from the portrait studio; absent uses the surface default. */
  modelId?: string;
  /** Immutable character input reserved before the provider job starts. */
  source?: {
    readonly name: string;
    readonly profile: unknown;
    readonly revision: string;
  };
  sink?: DiagnosticSink;
  /**
   * The player ceiling is two (issue #248); three or more stays admin-only and
   * is not accepted here. Defaults to one, which keeps every existing caller
   * byte-for-byte unchanged: one row, one auto-claimed pointer.
   */
  candidates?: 1 | 2;
  /** Absent for an ordinary generation — the common case, unchanged. */
  retry?: AvatarRetryRequest;
  /**
   * The client-minted token this request stamps on every row it reserves
   * (`meta.request.id`), so the studio can judge best-of-two completion by
   * which rows belong to THIS request rather than a client-side snapshot of
   * what existed before it (codex review round 2, threads 3–4). Absent for
   * a caller with no completion-tracking need of its own.
   */
  requestId?: string;
}

export interface GenerateAvatarResult {
  /** The first (or only) candidate's image id. */
  imageId: string;
  /** Every candidate's image id, in generation order — length 1 or 2. */
  imageIds: readonly string[];
}

// ---------------------------------------------------------------------------
// The avatar's cut
// ---------------------------------------------------------------------------

/**
 * The portrait studio's fixed viewpoint: facing the camera at medium distance,
 * which `visualCameraReadsOfSceneCamera` maps to the `waist_up` framing band —
 * the frame the selection cuts optional detail to and the adapter states
 * exposure within.
 */
export const AVATAR_PORTRAIT_CAMERA: SceneCameraSpec = {
  orientation: "toward_viewer",
  distance: "medium",
  height: "eye_level",
};

/** The camera id the selection fingerprints — a fixed studio viewpoint, not a committed scene camera. */
export const AVATAR_PORTRAIT_CAMERA_ID = "portrait_studio";

export type AvatarCutInput = StandaloneLaneCutInput;

/**
 * The avatar lane's cut of the character sheet — the standalone cut under the
 * portrait studio's camera. The one call `generateAvatar` makes and the one the
 * lane fixtures re-run without a database, so a test cannot quietly assemble
 * a different avatar than production does. Pure.
 */
export function buildAvatarCut(input: AvatarCutInput): StandaloneSubjectCut {
  return buildStandaloneLaneCut(input, { camera: AVATAR_PORTRAIT_CAMERA, cameraId: AVATAR_PORTRAIT_CAMERA_ID });
}

/**
 * The cut could not be assembled at all — a thrown build. A throw here is a
 * defect, but the resilient shape is a failed row carrying a diagnostic rather
 * than a lost turn, so the row fails BEFORE any provider spend.
 */
export const AVATAR_CUT_FAILED = "images.avatar.visual_cut_failed";

/**
 * The picked model has no active prompt binding for the portrait task and this
 * profile key. The row fails before provider spend naming the three
 * coordinates; nothing else is ever sent in its place.
 */
export const AVATAR_PROGRAM_UNBOUND = "images.avatar.program_unbound";

/**
 * Typed as the cut's OWN input (minus the sink, threaded separately) so a
 * degradation flag like `wardrobeUnavailable` can never be silently dropped at
 * this seam — an inline retype here once omitted it, and a refactor could have
 * reverted the failed-load-renders-topless fix with no type error.
 */
function tryBuildAvatarCut(input: Omit<AvatarCutInput, "sink">, sink?: DiagnosticSink): StandaloneSubjectCut | null {
  try {
    return buildAvatarCut({ ...input, ...(sink === undefined ? {} : { sink }) });
  } catch (err) {
    sink?.push(
      diag("warn", AVATAR_CUT_FAILED, "avatar visual cut failed to assemble", {
        path: "images.avatar",
        context: {
          characterId: input.characterId,
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        },
      }),
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// The avatar's program
// ---------------------------------------------------------------------------

/** What the avatar's program is compiled from: the row, its cut, and the picked profile. */
export interface AvatarProgramInput {
  readonly characterId: string;
  readonly characterName: string;
  /** `characters.authoringRevision`, serialized for the shared read-token contract. */
  readonly revision: string;
  /** The wardrobe rows' revisions, folded into the read. */
  readonly extraRevisions: readonly ImageSourceRevision[];
  readonly cut: StandaloneSubjectCut;
  readonly profile: ResolvedImageProfile;
  readonly sink?: DiagnosticSink;
}

/**
 * The avatar lane's prompt program over its cut (issue #256). Pure — the
 * exact call `generateAvatar` makes, exported so the lane fixtures compile a
 * portrait without a database.
 *
 * Every portrait profile the picker offers is bound: the three Qwen Image 2512
 * rows, Seedream 4.5, Seedream 5 Lite, both Stable Diffusion 3.5 Large rows,
 * Wan 2.7, NSFW FLUX Dev, LikeReality Pony and P-Image.
 *
 * Resolution is strict on the profile KEY, because this lane's models bind per
 * profile: 2512 carries three portrait rows (`portrait-standard`,
 * `portrait-fast`, `portrait-quality`) whose packs must stay separately
 * promotable, and SD 3.5 Large carries two. A key with no row resolves
 * `unbound` rather than borrowing a sibling profile's pack pins.
 *
 * No references: every portrait profile's reference policy allows no roles, so
 * a portrait is text-to-image and its identity travels entirely in the digest's
 * own descriptors rather than in an image.
 *
 * The operation states the honest default style — a photographic medium and no
 * descriptors — and the avatar's `realistic`/`stylized` toggle does NOT become
 * style descriptors here: turning it into a style claim would state the medium
 * twice, once in a channel the collision linter cannot reconcile with the
 * pack's rendering intent. The toggle is recorded on the row's meta.
 */
export function buildAvatarProgram(inputs: AvatarProgramInput): CharacterPromptProgramResult {
  const { cut, profile } = inputs;
  return buildCharacterPromptProgram({
    lane: "avatar",
    task: "portrait",
    profile,
    bindingProfileKey: profile.profile.key,
    cuts: [standaloneSubjectPromptCut(cut, { subjectId: inputs.characterId, name: inputs.characterName })],
    read: {
      kind: "standalone_character",
      characters: [{ characterId: inputs.characterId, revision: inputs.revision }],
      extraRevisions: [...inputs.extraRevisions],
    },
    references: [],
    operation: () => characterPortraitImageOperation(),
    // A portrait of a specific character with a lost identity or morphology
    // anchor is a picture of somebody else: the adapter's join-level check
    // fails the row before provider spend.
    refuseOnMissingRequired: true,
    ...(inputs.sink === undefined ? {} : { sink: inputs.sink }),
  });
}

/**
 * The precondition text a program answer fails the row with, or null for a
 * compiled program. A refusal already pushed its own diagnostic at the seam;
 * `unbound` pushes the lane's here, because the seam records nothing for an
 * ordinary "no row".
 */
function avatarProgramPrecondition(
  program: CharacterPromptProgramResult,
  characterId: string,
  sink?: DiagnosticSink,
): string | null {
  if (program.kind === "compiled") return null;
  if (program.kind === "refused") return program.refusal;
  sink?.push(
    diag("warn", AVATAR_PROGRAM_UNBOUND, "the picked model has no active prompt binding for the portrait task", {
      path: "images.avatar",
      context: { characterId, model: program.modelSlug, task: program.task, profileKey: program.profileKey },
    }),
  );
  return characterPromptUnboundRefusal(program);
}

/**
 * Avatar pipeline: the standalone visual cut compiled through the picked
 * profile's prompt program → that model's text-to-image (3:4), or monogram in
 * demo mode, through the shared reserve/save/fail lifecycle.
 *
 * The compiled program is the ONLY prompt this lane has. A render that compiles
 * none — a refused program, an unbound model, a cut that would not assemble —
 * fails its row through `failedPrecondition`, so no provider is called and no
 * generation diagnostic fires: a render that never ran did not fail to
 * generate. Demo mode compiles nothing and draws the monogram; the row's
 * `prompt` then carries the monogram's own label, so it describes the picture
 * that was drawn rather than a request nobody made, and a failed row carries no
 * prompt at all.
 *
 * The profile is resolved BEFORE the pipeline reserves a row so the row's meta
 * can record which model produced it. An unavailable explicit pick refuses the render.
 *
 * The cut's `meta.visualState` provenance is attached at RESERVE time, beside
 * `style`/`model`/`demo`: a thrown produce carries no meta, and the visual
 * moment that shaped the prompt must survive a failed render.
 */
export async function generateAvatar(input: GenerateAvatarInput): Promise<GenerateAvatarResult> {
  const style = input.style ?? "realistic";
  const demo = isDemoMode();
  const resolved = demo ? null : await resolveImageProfileForTask("portrait", input.modelId, input.sink);
  const model = resolved?.model ?? null;
  const [storedCharacter] = input.source
    ? [undefined]
    : await db().select().from(characters).where(eq(characters.id, input.characterId)).limit(1);
  const character = input.source
    ? { name: input.source.name, profile: input.source.profile, revision: input.source.revision }
    : storedCharacter
      ? { name: storedCharacter.name, profile: storedCharacter.profile, revision: String(storedCharacter.authoringRevision) }
      : undefined;
  const profile = parseOr(
    characterProfileSchema,
    character?.profile ?? {},
    emptyCharacterProfile(),
    input.sink,
    "characters.profile",
  );
  const load = character
    ? await loadDefaultWardrobeWithRevisions(input.userId, outfitItems(profile), input.sink)
    : { wardrobe: [], revisions: [] };
  const cut = character
    ? tryBuildAvatarCut(
        {
          characterId: input.characterId,
          profile,
          wardrobe: load.wardrobe,
          ...(load.failed === true ? { wardrobeUnavailable: true } : {}),
          ...((load.coverageUnreliableIds?.length ?? 0) > 0 ? { coverageUnreliable: true } : {}),
          // The character row's own revision plus every wardrobe row read for
          // this render — an edit to either mints a different token.
          readToken: standaloneCharacterReadToken({
            characterId: input.characterId,
            revision: character.revision,
            extraRevisions: load.revisions,
          }),
        },
        input.sink,
      )
    : null;

  // The program compiles only for a render that has a world to compile: a
  // character row, a cut that assembled, and a resolved profile (demo mode and
  // a task with no registered model have none).
  const program =
    character && cut && resolved
      ? buildAvatarProgram({
          characterId: input.characterId,
          characterName: character.name,
          revision: character.revision,
          extraRevisions: load.revisions,
          cut,
          profile: resolved,
          ...(input.sink === undefined ? {} : { sink: input.sink }),
        })
      : null;
  const compiled = program?.kind === "compiled" ? program : null;
  const programPrecondition = program === null ? null : avatarProgramPrecondition(program, input.characterId, input.sink);
  const monogramLabel = character?.name ?? "";
  const prompt = compiled?.prompt ?? (demo ? monogramLabel : "");

  // Issue #248 — best-of-two candidates and explicit retry semantics. The
  // route already refuses `same_composition` beside `candidates: 2` with its
  // own 400 (a replay is one render by definition), and the invariant is
  // repeated here so no caller of this function can slip a second,
  // differently-seeded frame past a request that asked to replay exactly one.
  const retry = input.retry;
  const candidateCount: 1 | 2 = retry?.mode === "same_composition" ? 1 : input.candidates === 2 ? 2 : 1;

  // The row named by a retry request, fetched once and never trusted until
  // either the eligibility table below (`same_composition`) or a plain
  // ownership/scope check (`new_variation`'s optional lineage pointer) says
  // so. Demo mode renders nothing real, so nothing here is worth a query.
  const retrySourceRow: AvatarReplaySourceRow | undefined =
    !demo && retry?.sourceImageId
      ? await db()
          .select({
            id: images.id,
            ownerId: images.ownerId,
            entityKind: images.entityKind,
            entityId: images.entityId,
            kind: images.kind,
            status: images.status,
            meta: images.meta,
          })
          .from(images)
          .where(eq(images.id, retry.sourceImageId))
          .limit(1)
          .then((rows) => rows[0])
      : undefined;

  // Lineage only, for a `new_variation` retry: an unowned or foreign id just
  // omits the pointer rather than refusing a request that needs no
  // eligibility at all. `same_composition` reads the row through the
  // eligibility table below instead, which reports WHY rather than silently
  // dropping it.
  const lineageSourceId: string | undefined =
    retry?.mode === "new_variation" &&
    retrySourceRow !== undefined &&
    retrySourceRow.ownerId === input.userId &&
    retrySourceRow.entityKind === "character" &&
    retrySourceRow.entityId === input.characterId &&
    (retrySourceRow.kind === "avatar" || retrySourceRow.kind === "portrait_variant")
      ? retrySourceRow.id
      : undefined;

  // The full eligibility check (issue #248 acceptance #2–#3: a changed model,
  // version or world state — appearance, wardrobe, prompt — must never pass
  // silently as "the same composition"). Demo mode renders a placeholder, not
  // a composition — there is no program to compile a fingerprint from — so a
  // same-composition request there refuses outright, through the same
  // refusal path and diagnostic, rather than falling through to a silent
  // fresh placeholder (correction round 2, finding 3). Otherwise the check is
  // only meaningful once a program actually compiled, since there is no
  // fingerprint to compare against — and the row already fails for THAT
  // reason regardless of any replay request, so the two checks never both
  // fire.
  const replayEligibility: AvatarReplayEligibility | null =
    retry?.mode !== "same_composition"
      ? null
      : demo
        ? { ok: false, reason: "demo_mode" }
        : compiled && resolved
          ? avatarReplayEligibility({
              source: retrySourceRow,
              ownerId: input.userId,
              characterId: input.characterId,
              current: {
                modelSlug: resolved.model.slug,
                profileId: resolved.profile.id,
                pinnedVersionId: pinnedImageModelVersion(resolved.model),
              },
              // A parse failure degrades to `null` — never `undefined` — so a
              // program whose provenance cannot be read refuses as
              // `program_unrecorded` instead of silently skipping the
              // world-state check it was meant to gate (correction round 2,
              // finding 2: the degradation direction must fail closed).
              programFingerprint:
                imagePromptProgramProvenanceSchema.safeParse(compiled.meta[IMAGE_PROMPT_PROGRAM_META_KEY]).data
                  ?.programFingerprint ?? null,
            })
          : null;
  // Pushes `images.avatar.replay_refused` with the reason code and returns the
  // row's failure sentence — never a silent fallback to a new variation.
  const replayPrecondition = avatarReplayPrecondition(replayEligibility, input.characterId, input.sink);
  const retrySeed = replayEligibility?.ok === true ? replayEligibility.seed : null;
  // The version the SOURCE ran under, or null when the replay follows the
  // floating latest — sent explicitly as `intent.versionId` below so the
  // wire pins exactly the id the row's `meta.retry.pinnedVersionId` reports
  // (codex review round 2, thread 1).
  const retryVersionId = replayEligibility?.ok === true ? replayEligibility.version.pinned : null;
  // A REFUSED same-composition request names a source that is unowned,
  // foreign, or does not exist — `images.source_image_id` carries no FK, so
  // writing it verbatim would let a refused row point at (or let a caller
  // probe the existence of) another owner's image. Only an ELIGIBLE replay's
  // source is honest lineage; `new_variation`'s pointer is separately
  // ownership-checked above (`lineageSourceId`).
  const retrySourceIdForRow =
    retry?.mode === "same_composition"
      ? (replayEligibility?.ok === true ? retry.sourceImageId : undefined)
      : lineageSourceId;

  // A two-candidate request mints one group id shared by both rows; a
  // single-candidate one (first-ever generation, or a plain retry) carries no
  // `meta.candidates` at all — byte-for-byte what today's row already writes.
  const candidateGroup = candidateCount === 2 ? newId() : null;

  // A cut that would not assemble is checked FIRST: a program is never built
  // over a cut that does not exist, so the two answers cannot both arise. A
  // refused replay is checked alongside the program's own preconditions, in
  // the same "fails before spend, names why" shape.
  const failedPrecondition = character
    ? cut === null
      ? "the avatar's visual cut could not be assembled"
      : (programPrecondition ?? replayPrecondition ?? (demo || model ? null : "no image model is registered for portraits"))
    : `character ${input.characterId} not found`;

  /**
   * One candidate's full reserve → generate → save-or-fail cycle. Shared by
   * both calls below so a two-candidate request cannot drift the two rows'
   * prompt, precondition or provenance apart — only `meta.candidates.index`
   * and the pointer claim differ.
   */
  async function renderOneCandidate(index: 1 | 2): Promise<string> {
    const { imageId } = await runImagePipeline({
      asset: {
        ownerId: input.userId,
        kind: "avatar",
        entityKind: "character",
        entityId: input.characterId,
        prompt,
        ...(retrySourceIdForRow ? { sourceImageId: retrySourceIdForRow } : {}),
        meta: {
          style,
          model: demo ? "demo" : qualifiedImageModelIdentity(model),
          demo,
          ...(cut?.digestMeta ?? {}),
          // The compiled program's own provenance, exactly as the entity lane
          // records it. Absent on a render that compiled none.
          ...(compiled?.meta ?? {}),
          // Lineage and which semantics this retry used — present only for an
          // actual retry, so an ordinary generation's meta stays unchanged.
          ...(retry
            ? {
                retry: {
                  mode: retry.mode,
                  ...(retrySourceIdForRow ? { sourceImageId: retrySourceIdForRow } : {}),
                  ...(retrySeed !== null ? { seed: retrySeed } : {}),
                  // Whether THIS replay held a version pin, and which one —
                  // present (even as `null`) only for an eligible
                  // same-composition replay, so the row says whether the
                  // version was held (correction round 2, finding 1).
                  ...(replayEligibility?.ok === true ? { pinnedVersionId: replayEligibility.version.pinned } : {}),
                },
              }
            : {}),
          ...(candidateGroup ? { candidates: { group: candidateGroup, index, of: candidateCount } } : {}),
          // Which client-minted request produced this row, and how many
          // candidates it asked for — the studio judges best-of-two
          // completion by this id rather than a client-side snapshot, which
          // could undercount rows created before the portraits list ever
          // loaded (codex review round 2, threads 3–4). Absent when the
          // caller sent no request id (an older client, a script).
          ...(input.requestId ? { request: { id: input.requestId, candidates: candidateCount } } : {}),
        },
      },
      failedPrecondition,
      preconditionMeta: (asset) => portraitWithoutProviderMeta(asset.id, input.modelId, resolved, "refused", "generate"),
      // Text-to-image at Vesper's 3:4, with no references — the simplest intent
      // there is. A failure still THROWS (this lane's ruled failure shape: the
      // shell's warn diagnostic plus the error-carrying event line), as an
      // `ImageProduceError` carrying the attempt's provenance, so a failed
      // avatar row records `meta.render` exactly as a failed variant row does:
      // the prediction id an operator traces, and a paid output's ids only
      // when the output was actually undelivered — an attempt record replaces
      // the ids the transport recorded before its download. The cut provenance
      // already landed at reserve time.
      produce: async (asset) => {
        if (demo || !resolved) {
          return { ok: true, image: monogramSvg(monogramLabel), meta: portraitWithoutProviderMeta(asset.id, input.modelId, resolved, "skipped", "generate") };
        }
        // Every other answer failed the row above, so a production render reaches
        // the provider only with a compiled program.
        if (compiled === null) throw new Error("avatar render reached the provider with no compiled prompt program");
        const transport = characterPromptTransport(compiled);
        const result = await runAvatarImage(
          {
            runId: asset.id,
            profile: resolved,
            requestedSelection: input.modelId,
            ...transport,
            target: { aspectRatio: IMAGE_TARGET_ASPECT },
            // The one seed this lane ever sends explicitly: a same-composition
            // replay's recorded value, merged over whatever controls the
            // transport already carries (e.g. a compiled negative prompt).
            // Every other render leaves this unset, so `resolveIntentSeed`
            // draws its own — unchanged from today.
            ...(retrySeed !== null ? { controls: { ...transport.controls, seed: retrySeed } } : {}),
            // The one explicit version pin this lane ever sends: a
            // same-composition replay's own recorded version, so the wire
            // pins exactly the weights that produced the source rather than
            // hoping a bare slug's floating latest still matches (codex
            // review round 2, thread 1). Every other render leaves this
            // unset and follows the model's own slug pin, if any.
            ...(retryVersionId !== null ? { versionId: retryVersionId } : {}),
          },
          input.sink,
        );
        const meta = {
          ...renderAttemptMeta(result.details?.attempt, result.details?.advisories).meta,
          runReport: result.report,
        };
        if (!result.ok) {
          throw new ImageProduceError(result.details?.error ?? result.failure.message, meta);
        }
        const image = result.artifacts[0];
        if (!image) throw new ImageProduceError(`${resolved.model.slug} returned no image`, meta);
        return { ok: true, image: Buffer.isBuffer(image.bytes) ? image.bytes : Buffer.from(image.bytes), meta };
      },
      // The CANDIDATE pointer, and nothing else — and only for a single-candidate
      // request. A two-candidate request claims NOTHING: the player chooses
      // through the existing promote action, exactly like choosing among
      // variants (issue #248 acceptance #1).
      ...(candidateCount === 1
        ? {
            onReady: async (asset: ImageRow) => {
              // A generated portrait is a proposal: it changes what the studio and
              // the library card show, and changes nothing about the character's
              // identity until the owner accepts it (`portrait-acceptance.ts`),
              // which is the one trigger for identity-pack preparation.
              await db().update(characters).set({ avatarImageId: asset.id }).where(eq(characters.id, input.characterId));
            },
          }
        : {}),
      onSettled: ({ imageId: id, status, startedMs }) =>
        void logEvent("image.avatar", {
          imageId: id,
          characterId: input.characterId,
          status,
          demo,
          durationMs: Date.now() - startedMs,
          ...(candidateGroup ? { candidateIndex: index } : {}),
        }),
      onThrown: ({ imageId: id, message }) =>
        void logEvent("image.avatar", {
          imageId: id,
          characterId: input.characterId,
          status: "failed",
          error: message.slice(0, 300),
          ...(candidateGroup ? { candidateIndex: index } : {}),
        }),
      failureDiagnostic: {
        code: "images.avatar.generate_failed",
        context: { characterId: input.characterId, ...(candidateGroup ? { candidateIndex: index } : {}) },
      },
      sink: input.sink,
    });
    return imageId;
  }

  // Sequential, never parallel: a failed first render must not orphan a
  // candidate group whose second half never ran.
  const first = await renderOneCandidate(1);
  const imageIds = candidateCount === 2 ? [first, await renderOneCandidate(2)] : [first];
  return { imageId: first, imageIds };
}

/**
 * A `coverage` column that is PRESENT but unparseable reads as this sentinel,
 * never as `[]`: covers-nothing is a positive bare claim, and a malformed row
 * is unknown state (the PR #152 bug class — bad data must not undress the body
 * it dresses). An ABSENT column keeps today's covers-nothing read: authored
 * silence, not damage.
 */
const COVERAGE_UNREADABLE = "unreadable";

const outfitExtrasSchema = z.object({
  coverage: z
    .union([z.array(z.string()), z.unknown().transform((): typeof COVERAGE_UNREADABLE => COVERAGE_UNREADABLE)])
    .optional(),
  layer: z
    .union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
    .optional()
    .catch(undefined),
  opacity: z.enum(["opaque", "sheer"]).catch("opaque"),
  sensory: z.object({ appearance: z.string().optional() }).optional().catch(undefined),
  subtype: z.string().optional().catch(undefined),
  category: z.string().optional().catch(undefined),
  braOverrides: braOverridesSchema.optional().catch(undefined),
  hairOcclusion: hairOcclusionSchema.optional().catch(undefined),
  tags: z.array(z.string()).catch([]),
});

/** The default outfit plus each row's revision — the read-token's wardrobe half. */
export interface AvatarWardrobeLoad {
  wardrobe: AvatarWardrobeItem[];
  /** One `items.updatedAt` revision per loaded row, in wardrobe order. */
  revisions: ImageSourceRevision[];
  /**
   * The lookup THREW — the empty wardrobe above is unknown state, not a
   * confirmed undressed character. The cut must not turn it into exposure
   * claims; coverage degrades to fully covered instead.
   */
  failed?: boolean;
  /**
   * Loaded rows whose `coverage` column could not be parsed — their
   * `coverage: []` above is unknown state, not covers-nothing. Exposure
   * computed over a wardrobe containing one of these must degrade toward
   * covered, never read the regions those garments actually cover as bare
   * (`images.avatar.coverage_unreadable` fires at the load site). Absent when
   * every row parsed.
   */
  coverageUnreliableIds?: string[];
}

/**
 * Load the character's default outfit as raw coverage-bearing wardrobe items,
 * plus the item-row revisions the standalone read token folds in — so an edit
 * to a worn item mints a new token rather than reusing the old composition's
 * name. Degrades to an empty load (coverage unknown) with a diagnostic.
 */
export async function loadDefaultWardrobeWithRevisions(
  ownerId: string,
  itemIds: readonly string[],
  sink?: DiagnosticSink,
): Promise<AvatarWardrobeLoad> {
  if (itemIds.length === 0) return { wardrobe: [], revisions: [] };
  try {
    const rows = await db()
      .select({
        id: items.id,
        name: items.name,
        description: items.description,
        definition: items.definition,
        updatedAt: items.updatedAt,
      })
      .from(items)
      .where(and(eq(items.ownerId, ownerId), inArray(items.id, [...itemIds])));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const wardrobe: AvatarWardrobeItem[] = [];
    const revisions: ImageSourceRevision[] = [];
    const coverageUnreliableIds: string[] = [];
    for (const id of itemIds) {
      const row = byId.get(id);
      if (!row) continue;
      const parsed = outfitExtrasSchema.safeParse(row.definition ?? {});
      const extras = parsed.success ? parsed.data : outfitExtrasSchema.parse({});
      // Unparseable coverage (or an unparseable definition wholesale) loads the
      // item with no coverage rows, and the LOAD carries the id — so exposure
      // consumers degrade toward covered instead of reading a bare region off a
      // row nobody could parse.
      const coverageUnreadable = !parsed.success || extras.coverage === COVERAGE_UNREADABLE;
      if (coverageUnreadable) coverageUnreliableIds.push(row.id);
      const coverage =
        extras.coverage === undefined || extras.coverage === COVERAGE_UNREADABLE ? [] : extras.coverage;
      const description = row.description?.trim() ?? "";
      // Resolved ONCE here (item override, else subtype default) so every
      // consumer of the row reads one band; sparse at `none`, which is what an
      // absent band resolves to anyway.
      const hairOcclusion = hairOcclusionForItem(extras.subtype, extras.hairOcclusion);
      wardrobe.push({
        id: row.id,
        name: row.name,
        coverage,
        layer: extras.layer,
        opacity: extras.opacity,
        ...(description ? { description } : {}),
        ...(extras.sensory?.appearance ? { appearance: extras.sensory.appearance } : {}),
        ...(extras.subtype ? { subtype: extras.subtype } : {}),
        ...(extras.category ? { category: extras.category } : {}),
        ...(extras.category === "bra" && extras.braOverrides ? { braOverrides: extras.braOverrides } : {}),
        ...(hairOcclusion === HAIR_OCCLUSION_NONE ? {} : { hairOcclusion }),
        ...(extras.tags.length > 0 ? { tags: extras.tags } : {}),
      });
      revisions.push({ owner: IMAGE_ITEM_PROJECTION_OWNER, entityId: row.id, revision: row.updatedAt.toISOString() });
    }
    if (coverageUnreliableIds.length > 0) {
      sink?.push(
        diag("warn", "images.avatar.coverage_unreadable", "worn item coverage column unreadable — exposure degrades toward covered", {
          path: "items.definition.coverage",
          context: { itemIds: coverageUnreliableIds },
        }),
      );
    }
    return { wardrobe, revisions, ...(coverageUnreliableIds.length > 0 ? { coverageUnreliableIds } : {}) };
  } catch (err) {
    sink?.push(
      diag("warn", "images.avatar.outfit_load_failed", "default outfit lookup failed — the cut's coverage degrades to unknown", {
        path: "items",
        context: {
          itemIds: [...itemIds],
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        },
      }),
    );
    return { wardrobe: [], revisions: [], failed: true };
  }
}

/** Render the occlusion-filtered default outfit as one readable prompt phrase. */
export function wardrobeOutfitText(wardrobe: ReadonlyArray<AvatarWardrobeItem>): string {
  if (wardrobe.length === 0) return "";
  const byGarment = resolveGarmentVisibility(toWornInputs(wardrobe));
  const worn = wardrobe.flatMap((item, index): SceneWornItem[] => {
    const visibility = byGarment.get(wardrobeGarmentKey(item, index));
    if (visibility === undefined || visibility === "hidden") return [];
    const subtypeLabel = clothingSubtypeLabel(item.subtype);
    return [
      {
        name: item.name,
        visibility: visibility === "hinted" ? "hinted" : "visible",
        ...(item.description ? { description: item.description } : {}),
        ...(item.appearance ? { appearance: item.appearance } : {}),
        ...(subtypeLabel ? { subtypeLabel } : {}),
      },
    ];
  });
  return wardrobeOutfitSummary(worn);
}

/** Resolve default outfit item ids to the readable phrase used by chat seeding. */
export async function defaultOutfitPhrase(
  ownerId: string,
  itemIds: readonly string[],
  sink?: DiagnosticSink,
): Promise<string> {
  if (itemIds.length === 0) return "";
  // Phrase read only: a failed load's empty phrase degrades to composer
  // inference, and the load reports itself — the failure marker has no consumer
  // here. Exposure/mint consumers must read the full load instead.
  return wardrobeOutfitText((await loadDefaultWardrobeWithRevisions(ownerId, itemIds, sink)).wardrobe);
}

const AVATAR_BATCH_SIZE = 5;

/** Generate avatars in bounded parallel batches; one failure never aborts the batch. */
export async function generateAvatarsBatch(
  characterIds: readonly string[],
  userId: string,
  sink?: DiagnosticSink,
): Promise<number> {
  return runInBatches(characterIds, AVATAR_BATCH_SIZE, (characterId) => generateAvatar({ characterId, userId, sink }));
}
