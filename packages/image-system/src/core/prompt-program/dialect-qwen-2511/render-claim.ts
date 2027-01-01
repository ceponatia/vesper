import type { ImageReferenceRole } from "../../capabilities/image-model-capabilities";
import type { ImagePromptSegment } from "../../render-intent/prompt-segments";
import type { SceneCaptureMode } from "../../scene-ir";
import type {
  ImageAngleBand,
  ImageCameraHeightBand,
  ImageDistanceBand,
  ImageFramingBand,
  ImageLightingBand,
} from "../camera-bands";
import type { ImageStyleMedium } from "../conflict-keys";
import {
  angleSentence,
  capitalize,
  captureModeSentence,
  describe,
  describeChange,
  distanceSentence,
  framingSentence,
  heightSentence,
  label,
  lightingSentence,
  listWords,
  mediumSentence,
  preservedMeanings,
  relationSentence,
  reportUnwordableClaimValue,
  sentence,
  spatialWord,
  stagingSentenceForVoice,
  unwordableImageClaimValue,
  viewerAppearanceSentence,
  viewerGeometrySentence,
  viewerIntimateSentence,
  viewerIsEmbodied,
} from "../dialect-qwen-prose";
import { type ImageDialectPositiveInput, SCENE_POSE_GUIDE_INSTRUCTION } from "../dialects";
import type { ImagePositiveClaim } from "../positive-claims";
import {
  imageSceneCaptureMode,
  imageSceneObscuredFace,
  imageScenePossessionOwners,
  imageSceneStagingForm,
} from "../scene-facts";
import type { SceneStagingSurfaceLog } from "../scene-staging-surfaces";
import { bindingSentence, claimSlot, faceVisibilitySentence, referenceAssignment } from "./reference-binding";
import {
  agree,
  identitySlotFor,
  type RenderState,
  subjectName,
  type SubjectVoice,
  their,
  theirs,
  they,
} from "./render-state";

// Before fitting: one segment per semantic claim. Preserve fit priorities and
// explicit refusal behavior; only grouped-emission rewrites surviving prose.

/**
 * Within-segment emission priorities for the operation band.
 *
 * The fitter orders segments of one kind by priority descending, and the
 * operation contract's claims all arrive at priority 100 — so these offsets are
 * how this dialect states the research doc's delta-first order (references,
 * then the change, then the preserve set, then geometry, then required
 * lettering) instead of inheriting the claim ids' alphabetical accident.
 * Fractions above 100 keep every operation claim ahead of a lab `raw.text`
 * claim and leave cross-kind trimming behavior untouched.
 *
 * They still order FITTING, which is the half that matters now: emission order
 * is {@link EMISSION_ORDER}'s, applied after the budget has had its say.
 */
const DELTA_PRIORITY = {
  reference: 100.5,
  change: 100.4,
  preserve: 100.3,
  geometry: 100.2,
  literalText: 100.1,
} as const;

/**
 * The binding sentence's own priority: below the operation band, above every
 * projection claim. It matters only under a hard provider ceiling, where
 * mandatory segments compress weakest-first by whole sentences — and the
 * binding is the one sentence an edit on this endpoint cannot do without.
 */
const IDENTITY_LOCK_PRIORITY = 99;

/**
 * The binding's adaptation for a face the shot cannot show: strictly under the
 * binding's priority, so a squeeze reaches it first, and emitted immediately
 * after it in {@link writeBinding} rather than by relying on the ordering.
 */
const FACE_VISIBILITY_PRIORITY = 98.9;

/**
 * Who is holding the camera, and therefore where the frame is standing.
 *
 * The disembodied first person is this dialect's own (#544 F3) and the rest are
 * the family's. "First-person POV through the viewer's own eyes; the viewer is
 * never visible in the image" put a PERSON in the room and then forbade drawing
 * them — a noun the model has to resolve, in a prompt whose composer was
 * separately writing "her attention fixed on the viewer across the room". The
 * replacement names the camera and nothing else: there is no viewer to leave out
 * of the frame, so there is no second body to compose.
 *
 * The embodied and selfie forms keep the family's measured wording. They are
 * different, separately measured cases: an embodied frame really does hold the
 * camera-holder's own limbs, and the possessive binding is the half that was
 * proven.
 */
function captureSentence(mode: SceneCaptureMode, subject: string | null): string {
  return mode === "first_person_disembodied"
    ? "Seen from the camera's own eye-level point of view."
    : captureModeSentence(mode, subject);
}

/**
 * The person count, as the sentence that CLOSES the instruction (#544 F3/D10).
 *
 * It sat third in the compiled prompt, thirty sentences before the end, which is
 * the one place a "nobody else is here" assertion cannot do its job. Stated last
 * it is the reader's final instruction, and the added clause is the positive
 * form of the failure it exists to prevent: an empty foreground rather than the
 * phantom second body a POV frame invites.
 *
 * `embodied` is a property of the SHOT rather than of the count, so it arrives
 * as a parameter — `operation.subject_count` has no idea whose eyes the frame is
 * through. The word "fully" is the retired prose builder's and is kept: on an
 * embodied frame the cast are the bodies the frame holds whole, and the
 * camera-holder's cropped forearm is not one of them.
 */
function closingSentence(count: number, embodied: boolean, voice: SubjectVoice | null): string {
  if (!Number.isFinite(count) || count <= 0) return "No people are present anywhere in the frame.";
  if (count === 1) {
    // No voice means no cast member this prompt can point at — an item render,
    // or a subject the projection never named. The impersonal form still makes
    // the assertion; it simply has nobody to make it about.
    if (voice === null) {
      return embodied
        ? "Exactly one person is fully in frame."
        : "Exactly one person is in the picture and nobody else; the foreground is clear.";
    }
    const who = capitalize(they(voice));
    const is = agree(voice, "is", "are");
    return embodied
      ? `${who} ${is} the only person fully in frame.`
      : `${who} ${is} the only person in the picture; the foreground is clear.`;
  }
  return embodied
    ? `Exactly ${count} people are fully in frame.`
    : `Exactly ${count} people are in the picture and nobody else; the foreground is clear.`;
}

/**
 * "Every visible body part is hers." — the total-possession binding.
 *
 * **Deliberately ABSTRACT, and it must stay that way.** The first draft of this
 * clause enumerated the limbs and the A/B run painted a phantom viewer hand
 * anyway: a limb noun summons a limb even when it is possessively bound. The
 * abstraction is the half doing the work. What changes here is only WHO it binds
 * to — a pronoun set makes the independent possessive available, which is the
 * shortest form of the same binding.
 *
 * No owner this prompt can name means no clause at all: silence beats a
 * possession sentence that binds nothing.
 */
function possessionSentence(
  input: ImageDialectPositiveInput,
  state: RenderState,
  value: unknown,
): string | null {
  const refs = imageScenePossessionOwners(value);
  const only = refs.length === 1 ? refs[0] : undefined;
  const sole = only === undefined ? null : (state.voices.get(only) ?? null);
  if (sole !== null && sole.pronouns !== null) return `Every visible body part is ${theirs(sole)}.`;
  const owners: string[] = [];
  for (const ref of refs) {
    // A voiceless owner falls back to their NAME and not to the projection's
    // neutral placeholder: "every visible body part belongs to the subject"
    // binds nothing, and silence is what this clause does with nothing to bind.
    const named = state.voices.get(ref)?.introduction ?? subjectName(input, ref);
    if (named !== null && !owners.includes(named)) owners.push(named);
  }
  if (owners.length === 0) return null;
  return `Every visible body part belongs to ${listWords(owners, "or")}.`;
}

/**
 * The rendering medium as an INSTRUCTION (#549).
 *
 * Stated rather than transformed, for the same reason {@link BAND_FRAMES} states
 * both spellings: "Rendered as a photograph" and "Render it as a photograph" are
 * one fact said to two readers, and a rule that turned one into the other would
 * be a grammar engine nobody asked for. The shared `mediumSentence` keeps the
 * measured descriptive wording for every other family.
 *
 * `unspecified` words nothing, which the claim selector already guarantees never
 * happens — the claim is only built for a known medium. Answering it honestly
 * keeps the switch total.
 */
function imperativeMediumSentence(medium: ImageStyleMedium): string {
  switch (medium) {
    case "photographic":
      return "Render it as a photograph, with real optics and natural surface detail.";
    case "illustration":
      return "Render it as an illustration.";
    case "anime":
      return "Render it in an anime style.";
    case "painting":
      return "Render it as a painting, with visible brushwork.";
    case "render_3d":
      return "Render it as a 3D render.";
    case "unspecified":
      return "";
  }
}

/**
 * How this endpoint says one claim.
 *
 * An exhaustive switch over the concept registry, so a new concept is a COMPILE
 * ERROR here rather than a claim that quietly never reaches a prompt.
 *
 * Still one segment per claim, deliberately: the fitter decides what a budget
 * squeeze keeps over exactly the units it always did, and the grouped emission
 * ({@link groupedSegments}) runs afterwards over the survivors. A claim whose
 * group rewrites it — a wardrobe list, a build sentence, a pose — renders here
 * anyway, because its length is what the budget is spent on.
 */
export function renderClaim(
  claim: ImagePositiveClaim,
  input: ImageDialectPositiveInput,
  state: RenderState,
  surfaces: SceneStagingSurfaceLog,
): ImagePromptSegment | null {
  const say = (text: string, priority: number = claim.priority): ImagePromptSegment => ({
    kind: claim.segmentKind,
    text: sentence(text),
    mandatory: claim.required,
    priority,
  });
  /** A sentence a helper may decline to write — null in, null out, never an empty segment. */
  const sayOrNull = (text: string | null): ImagePromptSegment | null => (text === null ? null : say(text));
  // A record no renderer understands words NOTHING (#544 D1). Declining it here
  // rather than interpolating a blank is what makes the drop visible: `"<subject>
  // is "` is not an empty segment, so a mutilated clause would have travelled in
  // place of the flattened structure this replaced. The shared compile step
  // records the claim as dropped, and a mandatory one refuses before spend.
  if (unwordableImageClaimValue(claim.value)) {
    reportUnwordableClaimValue(claim, input.sink);
    return null;
  }
  const value = describe(claim.value);
  const subject = label(input, claim.subjectRef);
  const object = label(input, claim.objectRef);
  const voice = claim.subjectRef === undefined ? null : (state.voices.get(claim.subjectRef) ?? null);
  /** A relation's subject end: the cast member's own pronoun, or a non-person's label. */
  const end = voice === null ? subject : they(voice);
  /** "<She> <verb> …" — the ordinary subject-scoped clause. */
  const of = (singular: string, plural: string, predicate: string): string =>
    `${capitalize(they(voice))} ${agree(voice, singular, plural)} ${predicate}.`;

  switch (claim.concept) {
    // --- Operation: the delta, in the research doc's order --------------------
    case "operation.change":
      // "One clear requested change" — the instruction this edit IS.
      return say(`Make exactly this change: ${describeChange(claim.value)}.`, DELTA_PRIORITY.change);
    case "operation.preserve": {
      // The LIMITED preserve set, named fact by fact. Deliberately no
      // "everything else stays" preamble: a blanket preserve fighting the
      // requested change is the documented squashed-figure failure.
      //
      // Named by what each fact IS, never by its key: the contract identifies
      // the preserved facts structurally and this is where that becomes
      // language (`preservedMeanings`). Nothing to say means no sentence — a
      // mandatory claim that renders nothing is a dropped claim, which the
      // compile refuses over rather than shipping an empty instruction.
      const preserved = preservedMeanings(input, claim.value);
      if (preserved.length === 0) return null;
      return say(`Keep ${listWords(preserved)} unchanged from the source.`, DELTA_PRIORITY.preserve);
    }
    case "operation.geometry":
      return say(
        value === "canvas_may_expand"
          ? "You may extend the canvas and paint in the newly required space rather than compressing the subject to fit."
          : "Recompose the frame as the new content requires.",
        DELTA_PRIORITY.geometry,
      );
    case "operation.subject_count":
      return say(closingSentence(Number(claim.value), viewerIsEmbodied(input), state.soleVoice));
    case "operation.literal_text":
      // Quoted and letter-exact — the family's text rendering is an advertised
      // strength, and quoting is how its model cards ask for exact lettering.
      return say(
        object === null
          ? `The text "${value}" is rendered exactly, sharp and fully legible.`
          : `${capitalize(object)} carries the text "${value}", rendered exactly, sharp and fully legible.`,
        DELTA_PRIORITY.literalText,
      );
    case "operation.reference_role": {
      const slot = claimSlot(input, state, claim.value as ImageReferenceRole, claim.subjectRef);
      if (slot === null) return null;
      state.slots.set(claim.id, slot);
      // An identity slot names a PERSON, and how this dialect names one is the
      // voice's ({@link SubjectVoice.indefinite}) — the label where there is one,
      // "a woman" where there is not, never the introduction, which would compile
      // "Image 1 shows the woman in Image 1". Every other role names a place or a
      // thing, whose label is the only name it has. This sentence is normally
      // ABSORBED into the binding; it is written only where the program stated no
      // identity claim for the slot to be merged into.
      const named = slot.role === "identity" ? (voice?.indefinite ?? subject) : subject;
      if (slot.role === "pose" && slot.sceneUse?.kind === "pose_guide") {
        return say(`Image ${slot.position} is the pose and camera guide. ${SCENE_POSE_GUIDE_INSTRUCTION}`, DELTA_PRIORITY.reference);
      }
      const assignment = referenceAssignment(slot.role, slot.position, named, slot.description);
      return assignment === null ? null : say(assignment, DELTA_PRIORITY.reference);
    }

    // --- Scene ----------------------------------------------------------------
    case "scene.mood":
      // ATMOSPHERE rather than mood (#550). "Mood" reads as a person's mood
      // beside a subject the prompt has just described, and this claim is the
      // room's: the composer's own label for how the scene FEELS, which a model
      // spends on light, colour and distance rather than on a face.
      return say(
        state.register === "imperative" ? `Keep the atmosphere ${value}.` : `The atmosphere is ${value}.`,
      );
    case "scene.capture_mode": {
      const mode = imageSceneCaptureMode(claim.value);
      // Only the selfie form names anybody, and it names the person whose arm the
      // camera is on — through the voice, so a scene lane that withheld the
      // display name gets "a phone selfie the woman in Image 1 is taking" rather
      // than one "the subject" is.
      return mode === null ? null : say(captureSentence(mode, voice?.introduction ?? subject));
    }
    case "scene.possession":
      return sayOrNull(possessionSentence(input, state, claim.value));
    case "scene.staging": {
      const form = imageSceneStagingForm(claim.value);
      if (form === null) return null;
      // ADOPTS the registry's wording, and this is the endpoint with the strongest
      // claim on it: the intimate scene route renders on 2511, and the templates
      // were tuned against exactly those renders on the Qwen edit family. The
      // measured residue is model behavior rather than scene meaning, so no typed
      // semantics could regenerate it and a rival sentence here would throw away
      // the only evidence there is.
      //
      // What is bound to `{name}` is this dialect's decision, and it is the VOICE
      // rather than the label: the scene lane offers a reference-anchored subject
      // no display name, so binding the label compiled "The subject standing with
      // the subject's back against the viewer's chest" on every intimate
      // arrangement. The template's own words are untouched either way —
      // `stagingSentenceForVoice` substitutes and nothing else — so the adopted
      // bytes are still the measured ones.
      return sayOrNull(
        stagingSentenceForVoice(
          surfaces.adopt(claim.id, form),
          voice?.introduction ?? subject ?? "the subject",
          voice?.pronouns ?? null,
        ),
      );
    }

    // --- Viewer ---------------------------------------------------------------
    case "viewer.body_geometry":
      return sayOrNull(viewerGeometrySentence(claim.value));
    case "viewer.appearance":
      return sayOrNull(viewerAppearanceSentence(claim.value));
    case "viewer.intimate_anatomy":
      return sayOrNull(viewerIntimateSentence(claim.value));

    // --- Subject --------------------------------------------------------------
    case "subject.identity": {
      // The identity travels in the reference, so the identity claim compiles to
      // the binding sentence — emitted once however many subjects the render
      // carries, and merged with the identity slots' own assignments.
      if (!state.lockEmitted) {
        // Every reference claim has already resolved its slot: `operation.*`
        // claims sit in the `operation` segment kind and this one in `identity`,
        // and the canonical claim order runs kinds in that sequence.
        const identitySlots = [...state.slots.values()].filter((slot) => slot.role === "identity");
        const binding = bindingSentence(input, state, identitySlots);
        if (binding === null) return null;
        state.lockEmitted = true;
        state.lockClaimId = claim.id;
        return say(binding, IDENTITY_LOCK_PRIORITY);
      }
      // Further subjects: the multi binding already covers "each person", so
      // their identity claims carry whatever the projection stated about them.
      return say(
        voice === null ? `${capitalize(value)}.` : `${capitalize(they(voice))}: ${value}.`,
        IDENTITY_LOCK_PRIORITY,
      );
    }
    case "subject.face_visibility": {
      const visibility = imageSceneObscuredFace(claim.value);
      if (visibility === null) return null;
      return say(
        faceVisibilitySentence(visibility, voice, identitySlotFor(input, claim.subjectRef)),
        FACE_VISIBILITY_PRIORITY,
      );
    }
    case "subject.apparent_age":
      // Text-authoritative by owner ruling: age text must correct an
      // age-ambiguous reference rather than inherit drift from it.
      return say(of("appears", "appear", value));
    case "subject.morphology":
      return say(of("has", "have", value));
    case "subject.absence":
      return say(of("has", "have", `${value}, shown plainly and anatomically correctly`));
    case "subject.appearance":
    case "subject.intimate_anatomy":
      return say(of("has", "have", value));
    case "subject.pose":
      return say(of("is", "are", value));
    case "subject.activity":
      // Same clause shape as a pose. The pose/activity split is a distinction in
      // the world rather than in English — different composer fields, different
      // provenance — and a dialect that invented a lexical difference would be
      // asserting something the value does not carry.
      return say(of("is", "are", value));
    case "subject.expression":
      return say(of("wears", "wear", `a ${value} expression`));
    case "subject.body_language":
    case "subject.current_state":
      return say(of("is", "are", value));
    case "subject.wardrobe":
      return say(of("wears", "wear", value));
    case "subject.hair_concealment":
      // The shared families' meaning, worded through this dialect's voice: the
      // possessive is the subject's own, which is their name where they have one
      // — byte-identical to `hairConcealmentSentence` there — and their pronoun
      // where the scene lane withheld it, instead of "the subject's hair is fully
      // covered" beside a prompt that otherwise says "she".
      //
      // It is the sentence that keeps hair off a render whose reference shows it,
      // and this dialect's binding no longer preserves hair at all — so nothing
      // here has to be adapted for a covered head.
      return say(`${capitalize(their(voice))} hair is fully covered by the headwear; no hair is visible.`);
    case "subject.exposure":
      return say(of("is", "are", value));

    // --- Camera ---------------------------------------------------------------
    case "camera.framing":
      return say(framingSentence(claim.value as ImageFramingBand));
    case "camera.distance":
      return say(distanceSentence(claim.value as ImageDistanceBand));
    case "camera.angle":
      // A camera fact carries no subject ref, so the person it is about is the
      // one this render has. With a cast, the band is stated without a pronoun
      // it could not resolve.
      return say(angleSentence(claim.value as ImageAngleBand, state.soleVoice === null ? null : they(state.soleVoice)));
    case "camera.height":
      return say(heightSentence(claim.value as ImageCameraHeightBand));
    case "camera.motion":
      // A still camera has nothing to say; saying it anyway spends budget on a
      // sentence that describes the absence of an effect.
      return value === "still" ? null : say(`Motion blur from ${value} movement.`);
    case "camera.lighting":
      return say(lightingSentence(claim.value as ImageLightingBand));

    // --- Relations ------------------------------------------------------------
    // Every relation band emits after the binding, so a relation whose subject is
    // a CAST MEMBER refers to them the way the rest of the prompt does — by
    // pronoun, or by the introduction where no pronoun may be used. `end` falls
    // back to the label for the ends that are not people: an item, a garment, a
    // place, none of which has a voice.
    //
    // The verb AGREES with that end for the same reason every subject clause
    // does: `they_them` takes the plural form for a single person, so a verb
    // stated in the singular compiled "They holds the cup" and "They is in
    // contact with …" for exactly the subjects whose pronoun set this dialect
    // now knows. A non-person end has no voice and `agree` gives it the
    // singular, which is what an item, a garment or a place takes.
    case "relation.wears":
      return relationSentence(say, end, agree(voice, "wears", "wear"), object);
    case "relation.holds":
      return relationSentence(say, end, agree(voice, "holds", "hold"), object);
    case "relation.contains":
      return relationSentence(say, end, agree(voice, "contains", "contain"), object);
    case "relation.attached_to":
      return relationSentence(say, end, agree(voice, "is attached to", "are attached to"), object);
    case "relation.located_at":
      return relationSentence(say, end, agree(voice, "is at", "are at"), object);
    case "relation.placement":
      return relationSentence(say, end, `${agree(voice, "is", "are")} ${spatialWord(value)}`, object);
    case "relation.contact":
      return relationSentence(say, end, agree(voice, "is in contact with", "are in contact with"), object);
    case "relation.acts_on":
      return relationSentence(say, end, agree(voice, "acts on", "act on"), object);

    // --- Item -----------------------------------------------------------------
    case "item.identity":
      return say(`${capitalize(value)}.`);
    case "item.form":
      // Bare, because this is where a projection files an authored description —
      // prose written for a reader, which any "Its form:" scaffolding would
      // wrap in a label the model then has to see past.
      return say(`${capitalize(value)}.`);
    case "item.material":
      return say(`Made of ${value}.`);
    case "item.color":
      return say(`Coloured ${value}.`);
    case "item.part":
      return say(`It has ${value}.`);
    case "item.marking":
      return say(`It carries the marking "${value}", rendered exactly and legibly.`);
    case "item.condition":
      return say(`Its condition: ${value}.`);
    case "item.contents":
      return say(`It contains ${value}.`);
    case "item.configuration":
      return say(`${capitalize(value)}.`);
    case "item.presentation":
      return say(`${capitalize(value)}.`);

    // --- Location -------------------------------------------------------------
    case "location.identity":
      return say(`${capitalize(value)}.`);
    case "location.kind":
      return say(`${capitalize(value)}.`);
    case "location.geometry":
    case "location.presentation":
      return say(`${capitalize(value)}.`);
    case "location.contents":
      // Bare for the same reason as `item.form`: a location's authored
      // description is already a sentence about the space.
      return say(`${capitalize(value)}.`);
    case "location.signage":
      return say(`A sign reads "${value}", rendered exactly and legibly.`);
    case "location.lighting":
      return say(state.register === "imperative" ? `Light the scene with ${value}.` : `Lit by ${value}.`);
    case "location.weather":
      return say(`The weather is ${value}.`);
    case "location.time":
      return say(`It is ${value}.`);
    case "location.condition":
      return say(`The place is ${value}.`);
    case "location.atmosphere":
      return say(`${capitalize(value)}.`);
    case "location.occupancy":
      return say(`${capitalize(value)}.`);

    // --- Style ----------------------------------------------------------------
    case "style.medium":
      return say(
        state.register === "imperative"
          ? imperativeMediumSentence(claim.value as ImageStyleMedium)
          : mediumSentence(claim.value as ImageStyleMedium),
      );
    case "style.descriptor":
    case "style.quality":
      return say(`${capitalize(value)}.`);

    // --- Raw ------------------------------------------------------------------
    case "raw.text":
      // Verbatim, deliberately. A lab caller has opted out of the fact-completeness
      // and collision guarantees, and rewriting their words would be the worst of
      // both worlds: no guarantee, and not what they typed either.
      return say(value);
  }
}
