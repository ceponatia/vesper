import { and, eq } from "drizzle-orm";
import {
  characterProfileSchema,
  emptyCharacterProfile,
  imageAgeAllowsIntimate,
  outfitItems,
  type SceneCameraSpec,
} from "@/contracts";
import { IMAGE_TARGET_ASPECT } from "@vesper/image-system/catalog";
import type { ImageLoraRenderBinding } from "@vesper/image-system/server";
import type { ImageSourceRevision } from "@vesper/image-system/authoring";
import type { ResolvedImageProfile } from "@vesper/image-system";
import { parseOr } from "@/lib/parse";
import { characters, db, images } from "../db";
import { isDemoMode, qualifiedImageModelIdentity } from "../ai";
import { resolveImageProfileForTask } from "./model-profiles";
import { portraitWithoutProviderMeta, runPortraitEdit } from "./portrait-image-system";
import { logEvent } from "../events";
import { log } from "@/server/log";
import { diag, type DiagnosticSink } from "@/contracts/diagnostics";
import type { IntimateRouteProvenance } from "@/contracts/images/intimate-scene-lora";
import type { PortraitVariantKind } from "@/contracts/images/portrait-variant";
import { standaloneCharacterReadToken } from "@/contracts/images/subject-digest";
import { PORTRAIT_IMAGE_KINDS, type ImageKind } from "./asset-storage";
import { runImagePipeline } from "./assets";
import { loadDefaultWardrobeWithRevisions } from "./avatar";
import { identityPackRenderReferences, type IdentityPackRenderReferencesResult } from "./identity-pack-consume";
import {
  buildCharacterPromptProgram,
  characterPromptTransport,
  characterPromptUnboundRefusal,
  variantChangeOperation,
  type CharacterPromptProgramResult,
} from "./character-prompt-program";
import { monogramSvg } from "./monogram";
import { resolveIntimateRoute } from "./nsfw-lora";
import {
  buildStandaloneLaneCut,
  standaloneSubjectPromptCut,
  type StandaloneLaneCutInput,
  type StandaloneSubjectCut,
} from "./standalone-subject-visual";

/** The bench kind, named rather than spelled at the routing decision. */
export const NSFW_TEST_VARIANT_KIND: PortraitVariantKind = "nsfw_test";

export interface GenerateVariantInput {
  characterId: string;
  userId: string;
  kind: PortraitVariantKind;
  instruction: string;
  /** Registry model id from the New Variant picker; absent uses the surface default. */
  modelId?: string;
  sink?: DiagnosticSink;
}

/**
 * The bench kind's refusal, or the model it will run on, the weights it will
 * send (null on a listed model rendering without its anatomy LoRA), and what
 * its row records about both.
 */
type NsfwTestRoute =
  | {
      ok: true;
      profile: ResolvedImageProfile;
      binding: ImageLoraRenderBinding | null;
      provenance: IntimateRouteProvenance;
    }
  | { ok: false; error: string };

/**
 * The `nsfw_test` kind's intimate route — the studio's half of the route
 * `nsfw-lora.ts` resolves for every nude-by-design lane.
 *
 * On a model the intimate-route policy lists (`INTIMATE_ROUTE_POLICIES`) the
 * bench renders on the picked profile itself, carrying the model's curated
 * anatomy LoRA only when one resolves: the reviewed answer for that model is
 * that it draws the anatomy unaided, so that render IS the test.
 *
 * On every other model it pairs the picked profile with the intimate model and
 * FAILS rather than degrades, which is the one place this kind departs from the
 * scene lane. A chat render that cannot assemble the LoRA still owes the player
 * a picture, so it falls back to the stock model and says so in a diagnostic. A
 * bench render exists to exercise the weights: quietly producing the tame
 * render on the ordinary variant model would answer a question the owner did
 * not ask, bill for it, and look like a result. The failed row carries the
 * missing leg's own words, which is what the studio tile shows.
 */
async function resolveNsfwTestRoute(profile: ResolvedImageProfile, sink?: DiagnosticSink): Promise<NsfwTestRoute> {
  const route = await resolveIntimateRoute(profile, sink);
  if (!route.ok) return { ok: false, error: `the NSFW test LoRA is unavailable (${route.leg}): ${route.message}` };
  return { ok: true, profile: route.profile, binding: route.binding, provenance: route.provenance };
}

// ---------------------------------------------------------------------------
// The variant's cut
// ---------------------------------------------------------------------------

/**
 * The edit's fixed viewpoint: facing the camera at full-figure distance, which
 * `visualCameraReadsOfSceneCamera` maps to the `full_figure` framing band. A
 * pose, setting or bench restage is not a waist-up portrait, and below-waist
 * morphology (a tail, digitigrade legs) is exactly the anchor the edit must
 * not lose — a waist-up frame would cut it.
 */
export const VARIANT_EDIT_CAMERA: SceneCameraSpec = {
  orientation: "toward_viewer",
  distance: "full_figure",
  height: "eye_level",
};

/** The camera id the selection fingerprints — this lane's fixed viewpoint, not a committed scene camera. */
export const VARIANT_EDIT_CAMERA_ID = "variant_edit";

export type VariantCutInput = StandaloneLaneCutInput;

/**
 * The variant lane's cut of the character sheet — the standalone cut under the
 * edit camera. The lane loads the default outfit for one reason: the camera's
 * perception and the exposure the adapter states must come from the saved
 * outfit, not from an assumed-bare body. No garment NAME reaches this prompt —
 * the reference image shows the clothes. Pure.
 */
export function buildVariantCut(input: VariantCutInput): StandaloneSubjectCut {
  return buildStandaloneLaneCut(input, { camera: VARIANT_EDIT_CAMERA, cameraId: VARIANT_EDIT_CAMERA_ID });
}

/**
 * The `nsfw_test` bench was asked of a character whose apparent age is not a
 * resolved adult (owner ruling 2026-10-01). The row is failed BEFORE any route
 * is resolved, any pack is read or any provider is called — through
 * `failedPrecondition`, like the lane's other refusals — whichever model was
 * picked, because the rule is the character's and not the endpoint's.
 */
export const VARIANT_NSFW_TEST_AGE_GATED = "images.variant.nsfw_test_age_gated";

/** What the studio tile says for an age-gated bench row. */
export const NSFW_TEST_AGE_REFUSAL = "the anatomy bench renders only a character whose apparent age resolves to an adult";

/**
 * The cut could not be assembled at all — a thrown build. The row is failed
 * BEFORE any provider spend, through `failedPrecondition` rather than
 * `produce`, so no `images.variant.generate_failed` fires: a render that never
 * ran did not fail to generate.
 */
export const VARIANT_CUT_FAILED = "images.variant.visual_cut_failed";

/**
 * The FINAL resolved model has no active prompt binding for the variant task
 * and this profile key. The row fails before provider spend naming the three
 * coordinates; nothing else is ever sent in its place.
 */
export const VARIANT_PROGRAM_UNBOUND = "images.variant.program_unbound";

/**
 * Typed as the cut's OWN input (minus the sink, threaded separately) so a
 * degradation flag like `wardrobeUnavailable` can never be silently dropped at
 * this seam — an inline retype in the avatar lane once omitted it, and a
 * refactor could have reverted the failed-load-renders-topless fix with no type
 * error.
 */
function tryBuildVariantCut(input: Omit<VariantCutInput, "sink">, sink?: DiagnosticSink): StandaloneSubjectCut | null {
  try {
    return buildVariantCut({ ...input, ...(sink === undefined ? {} : { sink }) });
  } catch (err) {
    sink?.push(
      diag("warn", VARIANT_CUT_FAILED, "variant visual cut failed to assemble", {
        path: "images.variant",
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
// The variant's program
// ---------------------------------------------------------------------------

/** Everything the program decision needs, in the order the lane learns it. */
interface VariantProgramInputs {
  readonly character: { readonly name: string; readonly updatedAt: Date } | undefined;
  /** The FINAL resolved profile — the intimate model when the bench route paired it, else the picked one. */
  readonly resolved: ResolvedImageProfile | null;
  readonly cut: StandaloneSubjectCut | null;
  readonly nsfwRoute: NsfwTestRoute | null;
  /** The SUCCESSFUL pack evaluation only — a refusal carries no references to number. */
  readonly packSelection: Extract<IdentityPackRenderReferencesResult, { ok: true }> | null;
  readonly input: GenerateVariantInput;
  readonly revisions: readonly ImageSourceRevision[];
}

/**
 * The variant lane's prompt program, or null when this render has nothing to
 * compile.
 *
 * Null is the ordinary answer for a render with no world to compile, not a
 * failure: demo mode, a lane with no resolved model, a cut that would not
 * assemble, a render whose final references are not known. Each of those
 * fails or draws its own way below.
 *
 * Every variant profile the picker offers is bound (#256) — Qwen Edit 2511,
 * Seedream 4.5, Seedream 5 Lite, Wan 2.7 and SDXL PuLID — and each resolves its
 * own model's dialect. They all share the profile key `variant-standard`, which
 * is exactly why resolution is keyed on the MODEL SLUG as well: a binding keyed
 * on the profile alone would hand one endpoint's packs to the other four.
 *
 * ## The bench kind
 *
 * `nsfw_test` takes the intimate route (`nsfw-lora.ts`), and binding
 * resolution runs on the FINAL resolved profile. On a model the intimate-route
 * policy lists, that is the picked profile itself; on every other model the
 * route pairs the picked profile with the intimate model (#457), so a
 * successful bench route resolves `qwen/qwen-image-edit-2511` under the picked
 * key, and 2511 carries a `variant-standard` row of its own.
 *
 * A FAILED bench route is the case worth guarding explicitly. `resolved` then
 * falls back to the picked profile, which the ordinary variant binding does
 * match — but the row is already doomed to refuse in `produce`, and compiling
 * would store a program describing a render nobody made. So it is skipped.
 *
 * A SUCCESSFUL bench route also passes `intimateReveal: true` to the shared
 * seam (#430) — whether or not it carries a LoRA, because the allowance is the
 * route's, never the weights': the cut's own `intimateAllowed` stays `false`
 * either way (a route-level projection beside the digest, not a change to what
 * the digest itself may carry), but the seam projects the cut's applicable exposed
 * anatomy as typed `subject.intimate_anatomy` facts through the same
 * `subjectIntimateRevealFacts` projection the scene lane and the staged
 * bench already use — covered or inapplicable anatomy stays out by the
 * projection's own rule. An ordinary variant kind states nothing new.
 */
export function activeVariantProgram(inputs: VariantProgramInputs): CharacterPromptProgramResult | null {
  const { character, resolved, cut, packSelection, input } = inputs;
  if (!character || resolved === null || cut === null) return null;
  // The bench route's own failure — see above.
  if (inputs.nsfwRoute !== null && !inputs.nsfwRoute.ok) return null;
  // The compiled prompt describes its references and picks its identity-lock
  // wording by their count, so it cannot be built before the final send list is
  // known. Without a pack the render refuses in `produce` anyway.
  if (packSelection === null) return null;
  return buildCharacterPromptProgram({
    lane: "variant",
    task: "variant",
    profile: resolved,
    // Strict on the lane's own profile key. It narrows to exactly the row this
    // profile was bound for, so a second `variant` profile added on this model
    // later cannot inherit a binding nobody wired it into.
    bindingProfileKey: resolved.profile.key,
    // A cast of one: a portrait variant is always one person.
    cuts: [standaloneSubjectPromptCut(cut, { subjectId: input.characterId, name: character.name })],
    read: {
      kind: "standalone_character",
      characters: [{ characterId: input.characterId, revision: character.updatedAt.toISOString() }],
      extraRevisions: [...inputs.revisions],
    },
    // Every reference this lane sends is the subject's own identity pack, so
    // each one names the one person the variant is of.
    references: packSelection.references.map((entry) => ({
      reference: entry.reference,
      subjectId: input.characterId,
      // What the accepted portrait behind this pack depicts (issue #551) — the
      // seam compares it with the cut being drawn and decides whether the
      // reference is still authoritative for hair and build.
      appearanceRevision: entry.appearanceRevision,
    })),
    operation: variantChangeOperation(input.kind, input.instruction),
    // An identity-critical lane refuses on a lost anchor rather than rendering a
    // stranger: the adapter's join-level check fails the row before provider
    // spend.
    refuseOnMissingRequired: true,
    // A SUCCESSFULLY paired bench route projects the cut's exposed anatomy
    // through the seam (#430); an ordinary variant spreads nothing, so its
    // input object stays byte-identical to before this field existed.
    ...(inputs.nsfwRoute?.ok ? { intimateReveal: true } : {}),
    ...(input.sink === undefined ? {} : { sink: input.sink }),
  });
}

/**
 * The precondition text a program answer fails the row with, or null for a
 * compiled program. A refusal already pushed its own diagnostic at the seam;
 * `unbound` pushes the lane's here, because the seam records nothing for an
 * ordinary "no row".
 */
function variantProgramPrecondition(
  program: CharacterPromptProgramResult,
  characterId: string,
  sink?: DiagnosticSink,
): string | null {
  if (program.kind === "compiled") return null;
  if (program.kind === "refused") return program.refusal;
  sink?.push(
    diag("warn", VARIANT_PROGRAM_UNBOUND, "the resolved model has no active prompt binding for the variant task", {
      path: "images.variant",
      context: { characterId, model: program.modelSlug, task: program.task, profileKey: program.profileKey },
    }),
  );
  return characterPromptUnboundRefusal(program);
}

/**
 * Portrait-variant pipeline (docs/images/pipelines/portrait-variants.md):
 * registry edit anchored to the accepted portrait's identity pack. Re-rolling
 * from the same pack avoids compounding identity drift across edits.
 * Identity-critical, so the reference comes from the identity-pack service
 * (`identityPackRenderReferences`) — profile-aware eligibility, candidate
 * roles, owned byte reads, provenance on the row's meta — and an ineligible
 * pack refuses the render rather than substituting another image. Runs on the
 * shared reserve → generate → save-or-fail → log shell (`runImagePipeline`);
 * failures mark the row failed and return its id.
 *
 * The compiled prompt program is the ONLY prompt this lane has (#256): the
 * active binding for the FINAL resolved model and this task, the character
 * world digest, and the program's positive text (`characterPromptTransport`).
 * The identity lock and the age anchor are the program's own claims
 * (`subject.identity`, `subject.apparent_age`), worded by each endpoint's
 * dialect. A render that compiles none — a refused program, an unbound model,
 * a cut that would not assemble — fails its row through `failedPrecondition`,
 * so no provider is called and no generation diagnostic fires. Demo mode draws
 * the monogram and the row's `prompt` carries its label; a failed row carries
 * no prompt at all.
 *
 * `meta.visualState` provenance is attached at reserve time either way, so the
 * visual moment survives a failed render, and a compiled render adds the
 * program's own `meta.promptProgram` and `meta.worldState` beside it.
 *
 * The render seam reports an edit failure as `ok: false` rather than throwing,
 * so this lane's generation failure is a RETURNED failure and pushes its own
 * `images.variant.generate_failed` (the ruled normalization). Its precondition
 * misses — no character, a refused program — stay out of that path entirely,
 * exactly like the entity lane's not-found; the pack evaluation and the seam
 * push their own diagnostics for the rest.
 */
export async function generateVariant(input: GenerateVariantInput): Promise<string> {
  const demo = isDemoMode();
  // The New Variant section has its OWN model picker (image-model-registry):
  // before the registry, only one provider model could edit, so this lane had no
  // choice to make and silently used it.
  const picked = demo ? null : await resolveImageProfileForTask("variant", input.modelId, input.sink);
  const nsfwTest = input.kind === NSFW_TEST_VARIANT_KIND;
  const [character] = await db().select().from(characters).where(eq(characters.id, input.characterId)).limit(1);
  const profile = parseOr(
    characterProfileSchema,
    character?.profile ?? {},
    emptyCharacterProfile(),
    undefined,
    "characters.profile",
  );
  // The bench's age gate, on the one read the cut is built from — the same
  // rule the reference-view plan applies to a `bare` view. Ahead of the route,
  // so an age-gated bench resolves no intimate model, reads no LoRA and
  // compiles no reveal on ANY model.
  const ageGated = nsfwTest && character !== undefined && !imageAgeAllowsIntimate(profile);
  if (ageGated) {
    input.sink?.push(
      diag("warn", VARIANT_NSFW_TEST_AGE_GATED, "the anatomy bench was refused: the character's apparent age is not a resolved adult", {
        path: "images.variant",
        context: { characterId: input.characterId, model: picked?.model.slug ?? null },
      }),
    );
  }
  // Resolved BEFORE the row is reserved, like every other model decision in this
  // lane: the row records the model it will run on, so a pairing decided later
  // would be a row that lies about its own render.
  const nsfwRoute = nsfwTest && picked && !ageGated ? await resolveNsfwTestRoute(picked, input.sink) : null;
  // The bench kind's route profile — the picked profile ON the intimate model,
  // or the picked profile itself on a listed model; the picked profile itself
  // for every other variant, unchanged.
  const resolved = nsfwRoute?.ok ? nsfwRoute.profile : picked;
  const model = resolved?.model ?? null;
  const load = character
    ? await loadDefaultWardrobeWithRevisions(input.userId, outfitItems(profile), input.sink)
    : { wardrobe: [], revisions: [] };
  // Guarded on the character: there is no row to take a read token from, and
  // that path is already a failed precondition.
  const cut = character
    ? tryBuildVariantCut(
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
            revision: character.updatedAt.toISOString(),
            extraRevisions: load.revisions,
          }),
        },
        input.sink,
      )
    : null;
  // An age-gated bench reads no pack: the row fails before anything would use it.
  const packIdentity: IdentityPackRenderReferencesResult | null =
    !demo && character && resolved && !ageGated
      ? await identityPackRenderReferences({
          ownerId: input.userId,
          characterId: input.characterId,
          profile: resolved,
          sink: input.sink,
        })
      : null;
  const packSelection = packIdentity?.ok ? packIdentity : null;

  const program = activeVariantProgram({
    character,
    resolved,
    cut,
    nsfwRoute,
    packSelection,
    input,
    revisions: load.revisions,
  });
  const compiled = program?.kind === "compiled" ? program : null;
  const programPrecondition = program === null ? null : variantProgramPrecondition(program, input.characterId, input.sink);
  const operation = resolved?.profile.operation ?? "edit";
  const monogramLabel = `${character?.name ?? ""} ${input.kind}`;
  const prompt = compiled?.prompt ?? (demo ? monogramLabel : "");

  const { imageId } = await runImagePipeline({
    asset: {
      ownerId: input.userId,
      kind: "portrait_variant",
      entityKind: "character",
      entityId: input.characterId,
      prompt,
      sourceImageId: packSelection?.references[0]?.reference.sourceImageId,
      meta: {
        variantKind: input.kind,
        demo,
        model: demo ? "demo" : qualifiedImageModelIdentity(model),
        // The weights this row ran on, by id — the same field the scene lane
        // records, and never the locator — and the bench route's own record:
        // the LoRA it sent or null, and why. Absent on every other kind.
        ...(nsfwRoute?.ok
          ? {
              ...(nsfwRoute.binding === null ? {} : { lora: nsfwRoute.binding.id }),
              intimateRoute: nsfwRoute.provenance,
            }
          : {}),
        ...(packSelection ? { identityReferences: packSelection.provenance } : {}),
        // The visual moment that shaped the prompt, attached at RESERVE time
        // beside the model decisions: a thrown or refused produce carries no
        // meta, and the provenance must survive a failed render.
        ...(cut?.digestMeta ?? {}),
        // The compiled program's own provenance, exactly as the entity lane
        // records it. Absent on a render that compiled none.
        ...(compiled?.meta ?? {}),
      },
    },
    // The row is on record for a missing character too — failed, unlogged. An
    // age-gated bench is refused first: nothing past the gate was resolved for
    // it. A cut that would not assemble comes next: a program is never built
    // over a cut that does not exist, so the two answers cannot both arise.
    failedPrecondition: character
      ? ageGated
        ? NSFW_TEST_AGE_REFUSAL
        : cut === null
          ? "the variant's visual cut could not be assembled"
          : programPrecondition
      : `character ${input.characterId} not found`,
    preconditionMeta: (asset) => portraitWithoutProviderMeta(asset.id, input.modelId, resolved, "refused", operation),
    produce: async (asset) => {
      const withoutProvider = (outcome: "refused" | "skipped") =>
        portraitWithoutProviderMeta(asset.id, input.modelId, resolved, outcome, operation);
      // Only reached once the character loaded, so the name fallback never fires.
      if (demo) return { ok: true, image: monogramSvg(monogramLabel), meta: withoutProvider("skipped") };
      // Precondition this lane can't satisfy, not a generation that failed: no diagnostic.
      if (!resolved) return { ok: false, error: "no image model is registered for portrait variants", meta: withoutProvider("refused") };
      // The bench kind IS its intimate route: a missing leg of the intimate-model
      // pairing fails the row with the reason rather than rendering the tame
      // picture the owner was testing against.
      if (nsfwRoute && !nsfwRoute.ok) return { ok: false, error: nsfwRoute.error, meta: withoutProvider("refused") };
      // The pack refusal: an ineligible pack REFUSES the render — the
      // substitution the integration spec forbids. The evaluation already
      // pushed its diagnostic, and a character with no usable canonical
      // portrait settles here with the pack's own explanation.
      if (!packSelection) {
        return {
          ok: false,
          error: packIdentity && !packIdentity.ok ? packIdentity.error : "identity references unavailable",
          meta: withoutProvider("refused"),
        };
      }
      // Every other answer failed the row above, so a production render reaches
      // the provider only with a compiled program.
      if (compiled === null) return { ok: false, error: "no compiled prompt program for this variant", meta: withoutProvider("refused") };
      const edit = await runPortraitEdit(
        {
          runId: asset.id,
          profile: resolved,
          requestedSelection: input.modelId,
          ...characterPromptTransport(compiled),
          // The identity the variant instruction modifies, which this lane
          // always re-rolls from rather than chaining edits: the pack's
          // candidate references for the resolved profile.
          references: packSelection.references.map((entry) => entry.reference),
          target: { aspectRatio: IMAGE_TARGET_ASPECT },
          // Already resolved against this model, version and task above, so the
          // render path leaves it alone and sends exactly these weights — and a
          // listed model's no-LoRA route sends none.
          ...(nsfwRoute?.ok && nsfwRoute.binding !== null ? { resolvedLora: nsfwRoute.binding } : {}),
        },
        input.sink,
      );
      if (!edit.ok) {
        input.sink?.push(
          diag("warn", "images.variant.generate_failed", edit.error.slice(0, 300), {
            context: { characterId: input.characterId, imageId: asset.id },
          }),
        );
      }
      return edit;
    },
    // Every branch past the character check logs — including the two failures,
    // which carry `durationMs` here where avatar/entity's thrown line does not.
    onSettled: ({ imageId: id, status, startedMs }) => void logVariant(id, input, status, startedMs),
    onThrown: ({ imageId: id, startedMs }) => void logVariant(id, input, "failed", startedMs),
    // The RETURNED render failure pushes this code inside produce (above); the
    // shell covers the thrown path, which nothing in this lane reaches today.
    // The two paths are exclusive, so the diagnostic can never double-fire.
    failureDiagnostic: { code: "images.variant.generate_failed", context: { characterId: input.characterId } },
    sink: input.sink,
  });
  return imageId;
}

function logVariant(imageId: string, input: GenerateVariantInput, status: string, started: number): Promise<void> {
  return logEvent("image.portrait_variant", {
    imageId,
    characterId: input.characterId,
    kind: input.kind,
    status,
    durationMs: Date.now() - started,
  });
}

export interface PromoteVariantResult {
  ok: boolean;
  error?: string;
}

/** Widened once so the membership test reads a plain `ImageKind`, not the literal tuple. */
const portraitKinds: readonly ImageKind[] = PORTRAIT_IMAGE_KINDS;

/**
 * Promotes a ready variant (or avatar) to the character's canonical avatar.
 *
 * Owner-strict in its OWN queries:
 * the promote route gates on `findOwnedCharacter` first, but a mutating service
 * must verify ownership itself rather than inherit it from a caller — and must
 * not infer it from `entityKind`/`entityId`, which are unverified metadata with
 * no FK (the S5 shape: pointing an owned image at a foreign PUBLIC entity must
 * buy nothing). Both rows are matched on `ownerId` in the same query as the id,
 * and a foreign row is reported as a plain miss, so a caller cannot use the
 * error to tell "not yours" from "does not exist".
 */
export async function promoteVariant(characterId: string, imageId: string, ownerId: string): Promise<PromoteVariantResult> {
  const [character] = await db()
    .select({ id: characters.id })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.ownerId, ownerId)))
    .limit(1);
  if (!character) return denyPromotion("images.promote.character_denied", "character not found", characterId, imageId, ownerId);

  const [image] = await db()
    .select()
    .from(images)
    .where(and(eq(images.id, imageId), eq(images.ownerId, ownerId)))
    .limit(1);
  if (!image) return denyPromotion("images.promote.image_denied", "image not found", characterId, imageId, ownerId);
  // Only an authored portrait (`PORTRAIT_IMAGE_KINDS`, the studio's own kinds)
  // may become the candidate. Everything else filed under the character passes
  // every other check here — owned, ready, pointed at this character — yet is
  // not a portrait: a hidden face crop (which would derive the next pack from a
  // crop of a crop), or chat content (#436), which is owner-only, so a promoted
  // scene would advertise an avatar no public viewer can load, travel with no
  // clone, and could be accepted as the identity source. An allow-list, so a kind
  // added later is refused until someone decides otherwise.
  if (!portraitKinds.includes(image.kind)) {
    return denyPromotion("images.promote.not_portrait_kind", "image is not a promotable portrait", characterId, imageId, ownerId);
  }
  // Not an authorization miss — an owned image that simply isn't paintable yet.
  if (image.status !== "ready") return { ok: false, error: `image status is ${image.status}` };
  if (image.entityKind !== "character" || image.entityId !== characterId) {
    return denyPromotion("images.promote.entity_mismatch", "image does not belong to this character", characterId, imageId, ownerId);
  }

  const updated = await db()
    .update(characters)
    .set({ avatarImageId: imageId })
    .where(and(eq(characters.id, characterId), eq(characters.ownerId, ownerId)))
    .returning({ id: characters.id });
  if (updated.length === 0) return { ok: false, error: "character not found" };
  // The CANDIDATE pointer moved, and nothing else did. Promotion — the studio's
  // own promote and the avatar upload, which promotes through here rather than
  // writing the pointer itself — puts a portrait on screen; the character's
  // identity source moves only when the owner accepts it
  // (`portrait-acceptance.ts`), which is what prepares the pack.
  return { ok: true };
}

/** Diagnostic for a rejected promotion (docs/resilience.md): logged, never thrown. */
function denyPromotion(
  code: string,
  error: string,
  characterId: string,
  imageId: string,
  ownerId: string,
): PromoteVariantResult {
  log.warn("images", `promote denied: ${error}`, { code, characterId, imageId, ownerId });
  return { ok: false, error };
}
