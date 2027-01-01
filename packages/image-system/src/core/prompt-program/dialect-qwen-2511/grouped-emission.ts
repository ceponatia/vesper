import type { ImagePromptSegment } from "../../render-intent/prompt-segments";
import { imageAppearancePhrase } from "../appearance-phrase";
import { composeAppearance, lowerLead } from "../appearance-prose";
import type { ImageConceptId } from "../concepts";
import { capitalize, describe, listWords, sentence } from "../dialect-qwen-prose";
import { type ImagePromptRegister, sceneReferenceWardrobeInstruction } from "../dialects";
import type { ImagePositiveClaim } from "../positive-claims";
import { agree, type RenderState, type SubjectVoice, them, they } from "./render-state";

// After fitting: classify and write the surviving claims in fluent, ordered bands.
// These writers only have the surviving segments and the per-pass render state.

/**
 * The semantic tag the character adapter puts on the appearance fact projected
 * from the character's stated gender — the same attribute the pronoun set is
 * derived from. A tag rather than a concept: the concept is `subject.appearance`
 * like every other sheet value, and only the tag says which one this is.
 */
const GENDER_ATTRIBUTE_TAG = "attribute:identity.gender";

/**
 * Whether a fact describes hair — the locus a projection files hair facts under.
 *
 * Both spellings a projection can produce. The character adapter files a
 * registry appearance attribute under its bare body-location id (`hair`), while
 * a visual-state fact carries `visualStateLocusKey`'s rendering of its locus,
 * which for a body locus is `bodyLocationId[:side][:detail]` — so a hair
 * presentation arrives as `hair` and a sided one would arrive as `hair:left`.
 * Accepting only the bare id would file a sided hair fact in the build list.
 */
function isHairLocus(claim: ImagePositiveClaim): boolean {
  return typeof claim.locus === "string" && /^hair(?:$|[\s.:_-])/iu.test(claim.locus);
}

/**
 * A current-state value the character adapter wrote as a TRAILING CLAUSE.
 *
 * The adapter renders every garment- and part-scoped reading as a fragment that
 * names its own garment or part — "with the sweater tucked in", "with the hair
 * worn loose", "with a bindi" (#544 F1) — because an unbound "tucked in" would
 * describe the person rather than the cloth. Wrapped in this dialect's ordinary
 * subject frame those compile "She is with the sweater tucked in", so a value
 * that opens with `with ` joins the sentence it qualifies instead of getting one.
 *
 * Detected from the VALUE rather than from the kind, because the kind is the
 * application's vocabulary and this layer has none of it — and because the same
 * kind renders both shapes: wetness at a body part says "damp at the hair",
 * which is a predicate and keeps the "She is …" frame.
 */
function isTrailingClause(claim: ImagePositiveClaim): boolean {
  return /^with\s/iu.test(describe(claim.value).trim());
}

/** "… , with the sweater tucked in and with a bindi" — the tail a band appends. */
function trailingClause(parts: readonly string[]): string {
  return parts.length === 0 ? "" : `, ${listWords(parts)}`;
}

/**
 * A phrase as a WORD-BOUNDED pattern — "is this phrase actually said here",
 * rather than "do these letters occur".
 *
 * The escape covers exactly the regex syntax characters, and no more: under the
 * `u` flag an escape of an ordinary character (`\-`) is a syntax error, so the
 * usual belt-and-braces escape list would turn a hyphenated posture into a
 * thrown `SyntaxError` on schema-legal input.
 */
function wordPattern(phrase: string): RegExp {
  return new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "iu");
}

/**
 * The bands this dialect emits in, in order.
 *
 * Reading order for an EDIT instruction: who the subject is and which image
 * carries them, what is being changed, what they look like, what they are
 * wearing, what they are doing, where the camera is, where they are, how it
 * should be rendered, and — last, where a "nobody else" assertion can do its job
 * — how many people the picture holds.
 */
const EMISSION_ORDER = [
  "binding",
  "change",
  "build",
  "wardrobe",
  "exposure",
  "pose",
  "capture",
  "setting",
  "mood",
  "style",
  "close",
] as const;

type EmissionGroup = (typeof EMISSION_ORDER)[number];

/**
 * Which band a concept is said in.
 *
 * Exhaustive over the concept registry for the same reason `renderClaim` is: a
 * new concept must be PLACED deliberately rather than landing wherever its
 * segment kind happened to sort it. The two are different questions — a kind
 * says what a piece of prompt text is, a band says which sentence of this
 * endpoint's instruction it belongs to — which is why an item's identity is
 * `identity` by kind and setting by band.
 */
function groupOf(concept: ImageConceptId): EmissionGroup {
  switch (concept) {
    case "operation.reference_role":
    case "subject.identity":
    case "subject.face_visibility":
      return "binding";
    case "operation.change":
    case "operation.preserve":
    case "operation.geometry":
    case "operation.literal_text":
    case "raw.text":
      return "change";
    case "subject.apparent_age":
    case "subject.morphology":
    case "subject.absence":
    case "subject.appearance":
      return "build";
    case "subject.wardrobe":
    case "subject.current_state":
    case "subject.hair_concealment":
    case "relation.wears":
      return "wardrobe";
    case "subject.exposure":
    case "subject.intimate_anatomy":
      return "exposure";
    case "subject.pose":
    case "subject.activity":
    case "subject.expression":
    case "subject.body_language":
    case "scene.possession":
    case "scene.staging":
    case "relation.holds":
    case "relation.contact":
    case "relation.acts_on":
      return "pose";
    case "scene.capture_mode":
    case "camera.framing":
    case "camera.distance":
    case "camera.angle":
    case "camera.height":
    case "camera.motion":
    case "viewer.body_geometry":
    case "viewer.appearance":
    case "viewer.intimate_anatomy":
      return "capture";
    case "camera.lighting":
    case "relation.contains":
    case "relation.attached_to":
    case "relation.located_at":
    case "relation.placement":
    case "item.identity":
    case "item.form":
    case "item.material":
    case "item.color":
    case "item.part":
    case "item.marking":
    case "item.condition":
    case "item.contents":
    case "item.configuration":
    case "item.presentation":
    case "location.identity":
    case "location.kind":
    case "location.geometry":
    case "location.presentation":
    case "location.contents":
    case "location.signage":
    case "location.lighting":
    case "location.occupancy":
      return "setting";
    case "scene.mood":
    case "location.weather":
    case "location.time":
    case "location.condition":
    case "location.atmosphere":
      return "mood";
    case "style.medium":
    case "style.descriptor":
    case "style.quality":
      return "style";
    case "operation.subject_count":
      return "close";
  }
}

/**
 * Which band THIS claim is said in — {@link groupOf} plus the one exception a
 * concept id cannot express.
 *
 * A hairstyle and a garment's tuck are the same concept (`subject.current_state`)
 * and belong in different sentences: the hairstyle qualifies the head the build
 * band just described, the tuck qualifies the garment list. The concept says
 * neither; the claim's LOCUS and the shape of its value say both. Kept as a
 * wrapper rather than folded into `groupOf` so that switch stays exhaustive over
 * the concept registry — a new concept is still a compile error there — and so
 * the exception is one readable rule instead of a special case inside a
 * 60-branch switch.
 */
function groupOfClaim(claim: ImagePositiveClaim): EmissionGroup {
  if (claim.concept === "subject.current_state" && isHairLocus(claim) && isTrailingClause(claim)) return "build";
  return groupOf(claim.concept);
}

/** One emitted sentence and the claims it speaks for. */
interface GroupSentence {
  readonly text: string;
  readonly claims: readonly ImagePositiveClaim[];
}

/**
 * What every band writer may read: the per-compile state (voices, resolved
 * slots, which claim carries the binding) and each surviving claim's own
 * rendered sentence. Deliberately not the whole dialect input — a writer that
 * could reach the claim list again could emit a claim the budget removed.
 */
interface EmitContext {
  readonly state: RenderState;
  /** The fitted segment each surviving claim rendered, by claim id. */
  readonly rendered: ReadonlyMap<string, ImagePromptSegment>;
}

/** One claim as the sentence it already rendered — fitting's own text, compression included. */
function asRendered(context: EmitContext, claim: ImagePositiveClaim): GroupSentence | null {
  const segment = context.rendered.get(claim.id);
  return segment === undefined ? null : { text: segment.text, claims: [claim] };
}

/** Claims of one concept, in the order the program stated them. */
function withConcept(claims: readonly ImagePositiveClaim[], ...concepts: ImageConceptId[]): ImagePositiveClaim[] {
  return claims.filter((claim) => concepts.includes(claim.concept));
}

/** The claim values of one concept, as list entries. */
function valuesOf(claims: readonly ImagePositiveClaim[]): string[] {
  return claims.map((claim) => lowerLead(describe(claim.value))).filter((entry) => entry.length > 0);
}

/** The subjects a band speaks about, in first-stated order — an ensemble keeps its people apart. */
function bySubject(claims: readonly ImagePositiveClaim[]): { ref: string | undefined; claims: ImagePositiveClaim[] }[] {
  const groups: { ref: string | undefined; claims: ImagePositiveClaim[] }[] = [];
  for (const claim of claims) {
    const found = groups.find((group) => group.ref === claim.subjectRef);
    if (found === undefined) groups.push({ ref: claim.subjectRef, claims: [claim] });
    else found.claims.push(claim);
  }
  return groups;
}

/** The voice for a band's subject group. */
function voiceOf(context: EmitContext, ref: string | undefined): SubjectVoice | null {
  return ref === undefined ? null : (context.state.voices.get(ref) ?? null);
}

/**
 * The two spellings of one merged band's frame (#549).
 *
 * A band is not a verb: "wears" and "Dress … in" are the same band said to two
 * different readers, and the expression band takes "wears" in the descriptive
 * voice and "Give" in the imperative one — nothing derivable from the other
 * half. So the pairs are stated, once, rather than transformed.
 *
 * The imperative binds to the OBJECT pronoun ("Dress her in …"), which is what
 * an instruction about a person takes, and falls back to the introduction where
 * no pronoun may be used, exactly as the descriptive frame does.
 */
const BAND_FRAMES = {
  /** What the body is: "She has a slim build." / "Give her a slim build." */
  build: { singular: "has", plural: "have", imperative: "Give", preposition: "" },
  /** The garment list: "She wears …" / "Dress her in …" */
  garments: { singular: "wears", plural: "wear", imperative: "Dress", preposition: "in " },
  /** A state or an action: "She is …" / "Show her …" */
  state: { singular: "is", plural: "are", imperative: "Show", preposition: "" },
  /** A homeless trailing clause: "She is seen with …" / "Show her with …" */
  seen: { singular: "is seen", plural: "are seen", imperative: "Show", preposition: "" },
  /** The face: "She wears a wary expression." / "Give her a wary expression." */
  expression: { singular: "wears", plural: "wear", imperative: "Give", preposition: "" },
} as const;

type BandFrame = keyof typeof BAND_FRAMES;

/** "<She> <verb> a, b and c." / "<Verb> her a, b and c." — one merged band's sentence. */
function bandSentence(
  register: ImagePromptRegister,
  voice: SubjectVoice | null,
  frame: BandFrame,
  body: string,
): string {
  const form = BAND_FRAMES[frame];
  if (register === "imperative") return sentence(`${form.imperative} ${them(voice)} ${form.preposition}${body}.`);
  return sentence(`${capitalize(they(voice))} ${agree(voice, form.singular, form.plural)} ${body}.`);
}

/**
 * The binding band: one sentence naming the subject and their image, the
 * adaptation for a face the shot cannot show, and the non-identity slots.
 *
 * The identity slots' own assignment claims are ABSORBED — the binding sentence
 * is where they are stated — and they still carry their own segment through
 * fitting, so a slot the payload lost still refuses the compile.
 */
function writeBinding(claims: readonly ImagePositiveClaim[], context: EmitContext): GroupSentence[] {
  const sentences: GroupSentence[] = [];
  const references = withConcept(claims, "operation.reference_role");
  const identityRefs = references.filter((claim) => context.state.slots.get(claim.id)?.role === "identity");
  const lock = claims.find((claim) => claim.id === context.state.lockClaimId);
  const bound = lock === undefined ? null : asRendered(context, lock);
  // Every other subject's identity claim is ABSORBED as well: the multi
  // binding already introduces each person by their own image, and "They: the
  // same person shown in the reference image." beside it would be a second,
  // worse sentence about a payload of two images. The claim still rendered its
  // own segment for fitting; only its text is discarded here.
  const furtherIdentity = withConcept(claims, "subject.identity").filter(
    (claim) => claim.id !== context.state.lockClaimId,
  );
  if (lock !== undefined && bound !== null) {
    const sceneIdentities = identityRefs.flatMap((claim) => {
      const slot = context.state.slots.get(claim.id);
      return slot?.sceneUse?.kind === "identity" ? [slot] : [];
    });
    const scope = sceneIdentities.length === 0 || sceneIdentities.some(({ sceneUse }) => sceneUse?.kind === "identity" && sceneUse.front)
      ? []
      : ["Use the likeness references for identity and proportions, not for pose, framing, or setting."];
    const wardrobe = sceneIdentities.flatMap((slot) => {
      if (slot.sceneUse?.kind !== "identity" || slot.sceneUse.wardrobe === undefined) return [];
      const voice = slot.subjectRef === undefined ? null : (context.state.voices.get(slot.subjectRef) ?? null);
      return [sceneReferenceWardrobeInstruction(voice?.binding ?? `the subject in Image ${slot.position}`, slot.sceneUse.wardrobe)];
    });
    sentences.push({ text: [bound.text, ...scope, ...wardrobe].join(" "), claims: [lock, ...identityRefs, ...furtherIdentity] });
  } else {
    // No binding sentence — an identity claim this program never stated. The
    // slots then speak for themselves rather than going unmentioned.
    for (const claim of identityRefs) {
      const rendered = asRendered(context, claim);
      if (rendered !== null) sentences.push(rendered);
    }
  }
  for (const claim of withConcept(claims, "subject.face_visibility")) {
    const rendered = asRendered(context, claim);
    if (rendered !== null) sentences.push(rendered);
  }
  if (lock === undefined || bound === null) {
    for (const claim of furtherIdentity) {
      const rendered = asRendered(context, claim);
      if (rendered !== null) sentences.push(rendered);
    }
  }
  for (const claim of references) {
    if (identityRefs.includes(claim)) continue;
    const rendered = asRendered(context, claim);
    if (rendered !== null) sentences.push(rendered);
  }
  return sentences;
}

/**
 * The build band: the age anchor, ONE sentence describing the person — and the
 * hair's own trailing clauses, riding it.
 *
 * One sentence rather than a build sentence and a hair sentence, because the
 * registry's phrases compose (#547): "She has a slim, lightly toned build with
 * slender arms and a subtle waist, and healthy dark-brown hair worn loose to
 * mid-back" is one description of one person, where the two sentences it
 * replaced were two registry listings in a sentence's shape. The group ORDER is
 * {@link APPEARANCE_CLAUSE_ORDER}'s, and the LOCUS is no longer consulted at
 * all: which clause a fact belongs in is the registry's own declaration, where
 * splitting the band by body location could only ever separate hair from
 * everything else.
 *
 * A hairstyle is a `subject.current_state` fact, which the wardrobe band owns by
 * concept; `groupOfClaim` re-files the `with …` shape of it here because it is a
 * statement about the head this sentence just described, and the garment
 * sentence is the wrong host for it. Anything the re-filing did not send here is
 * not a hair fragment.
 *
 * A re-filed state that carries a PHRASE joins the description as a piece of it
 * rather than trailing the finished sentence: a committed hairstyle replaces the
 * sheet's own hair trailer upstream, so it belongs exactly where that trailer
 * would have sat — "dark-brown hair worn loose to mid-back", not "dark-brown
 * hair to mid-back, with the hair worn loose". A state with no phrase is a
 * fragment nobody took apart, and it keeps the trailing clause it always had.
 */
function writeBuild(claims: readonly ImagePositiveClaim[], context: EmitContext): GroupSentence[] {
  const sentences: GroupSentence[] = [];
  const register = context.state.register;
  for (const group of bySubject(claims)) {
    const voice = voiceOf(context, group.ref);
    for (const claim of withConcept(group.claims, "subject.apparent_age")) {
      const rendered = asRendered(context, claim);
      if (rendered !== null) sentences.push(rendered);
    }
    const described = withConcept(group.claims, "subject.morphology", "subject.appearance");
    const worn = withConcept(group.claims, "subject.current_state");
    // Told apart by the VALUE, like every other shape question this dialect
    // asks: a phrased state has pieces to compose with, an unphrased one has
    // only the clause its owner wrote.
    const composed = worn.filter((claim) => imageAppearancePhrase(claim.value) !== null);
    const trailed = worn.filter((claim) => imageAppearancePhrase(claim.value) === null);
    // A stated gender is what a GENDERED pronoun set already says, so beside one
    // it is a fact the sentence has spent on "She" — absorbed into the build
    // sentence rather than listed as "gender: female" inside it. It is kept
    // whenever no pronoun carries it: a shared set, none stated at all, or
    // `they_them`, which the application supplies for every androgynous and
    // nonbinary value while the gender attribute keeps the natal build
    // distinction those values still carry ({@link ImagePronounWords.carriesGender}).
    // "They" conveys neither variant, and this family's reference no longer
    // preserves build, so absorbing it would leave nothing saying which body.
    const carriedByPronoun = (claim: ImagePositiveClaim): boolean =>
      voice?.pronouns?.carriesGender === true && claim.semanticTags.includes(GENDER_ATTRIBUTE_TAG);
    const spoken = described.filter((claim) => !carriedByPronoun(claim));
    const body = composeAppearance([...(spoken.length > 0 ? spoken : described), ...composed]);
    const wornParts = valuesOf(trailed);
    if (body.length > 0) {
      sentences.push({
        // Every claim the sentence absorbed is attributed to it — the gender the
        // pronoun carried and the hairstyle clause included. A claim folded into
        // another's sentence is not a dropped claim, and recording it anywhere
        // else would say the render lost it.
        text: bandSentence(register, voice, "build", `${body}${trailingClause(wornParts)}`),
        claims: [...described, ...worn],
      });
    } else if (wornParts.length > 0) {
      sentences.push({ text: bandSentence(register, voice, "seen", listWords(wornParts)), claims: trailed });
    }
    // An absence keeps its own sentence: the "shown plainly and anatomically
    // correctly" half is an instruction about how to draw it, not another
    // feature to list beside a waist and an arm.
    for (const claim of withConcept(group.claims, "subject.absence")) {
      const rendered = asRendered(context, claim);
      if (rendered !== null) sentences.push(rendered);
    }
  }
  return sentences;
}

/**
 * The wardrobe band: every garment in ONE sentence, in the order the projection
 * stated them, with each garment-scoped reading trailing that sentence rather
 * than becoming a second statement about the same cloth.
 *
 * The fold this replaced matched a presentation to a garment by LOCUS, and in
 * production the two loci never match: a garment fact is filed at
 * `item:<instanceId>` and the reading about it at `garment_part:<instance>:<part>`
 * (`apps/web` `visual-state/locus.ts`). So every reading fell through to the
 * "She is …" branch and compiled "She is with the sweater tucked in". The
 * adapter already names the garment inside its own fragment (#544 F1), so the
 * clause needs no matching at all — it needs a sentence to hang on, and the
 * garment list is it.
 *
 * A reading that is NOT a trailing clause keeps the subject frame: "She is damp
 * at the hair, blindfolded" is a statement about the person, and the two shapes
 * are told apart by the value rather than by the kind ({@link isTrailingClause}).
 */
function writeWardrobe(claims: readonly ImagePositiveClaim[], context: EmitContext): GroupSentence[] {
  const sentences: GroupSentence[] = [];
  const register = context.state.register;
  for (const group of bySubject(claims)) {
    const voice = voiceOf(context, group.ref);
    const garments = withConcept(group.claims, "subject.wardrobe");
    const states = withConcept(group.claims, "subject.current_state");
    const trailing = states.filter(isTrailingClause);
    const plain = states.filter((state) => !isTrailingClause(state));
    const wornParts = valuesOf(garments);
    const trailingParts = valuesOf(trailing);
    if (wornParts.length > 0) {
      sentences.push({
        text: bandSentence(register, voice, "garments", `${listWords(wornParts)}${trailingClause(trailingParts)}`),
        // The absorbed readings are attributed to the sentence that carries
        // them: a clause folded into another claim's sentence is not a dropped
        // claim, and recording it anywhere else would say the render lost it.
        claims: [...garments, ...trailing],
      });
    } else if (trailingParts.length > 0) {
      sentences.push({ text: bandSentence(register, voice, "seen", listWords(trailingParts)), claims: trailing });
    }
    const plainParts = valuesOf(plain);
    if (plainParts.length > 0) {
      // A predicate reading is an ASSERTION in either register. "Show her damp
      // at the hair" instructs the model to make her wet; "She is damp at the
      // hair" tells it she already is, which is what the state fact says — the
      // wetness is a condition of the person the render is of, not an edit to
      // perform on her. The imperative register exists because this endpoint
      // reads its prompt as an edit instruction, and stating a condition it
      // must honour is not the same as commanding a change.
      sentences.push({ text: bandSentence("descriptive", voice, "state", listWords(plainParts)), claims: plain });
    }
    for (const claim of withConcept(group.claims, "subject.hair_concealment", "relation.wears")) {
      const rendered = asRendered(context, claim);
      if (rendered !== null) sentences.push(rendered);
    }
  }
  return sentences;
}

/** The exposure band: what is bare, and the anatomy that is then visible. */
function writeExposure(claims: readonly ImagePositiveClaim[], context: EmitContext): GroupSentence[] {
  const sentences: GroupSentence[] = [];
  const register = context.state.register;
  for (const group of bySubject(claims)) {
    const voice = voiceOf(context, group.ref);
    const exposure = withConcept(group.claims, "subject.exposure");
    const anatomy = withConcept(group.claims, "subject.intimate_anatomy");
    const bare = valuesOf(exposure);
    if (bare.length > 0) {
      sentences.push({ text: bandSentence(register, voice, "state", listWords(bare)), claims: exposure });
    }
    const shown = valuesOf(anatomy);
    if (shown.length > 0) {
      sentences.push({ text: bandSentence(register, voice, "build", listWords(shown)), claims: anatomy });
    }
  }
  return sentences;
}

/**
 * The pose band: UP TO TWO grammatical sentences — the pose, and the activity
 * (#548).
 *
 * One sentence per band is not a goal and never was; two short grammatical
 * sentences beat one malformed one. Joined under a single "She is …" frame, two
 * composer phrases fused into "She is standing at the craft services table,
 * turned slightly toward the camera, a small smile playing at her lips as she
 * looks into the lens and reaching for a cup of coffee, her attention on the
 * camera across the room." — a sentence no structural assertion could see was
 * broken, because every property it was asked about was true of it. The POSE is
 * where the body is, the ACTIVITY is what it is doing, and English gives each
 * its own subject.
 *
 * The expression folds into whichever sentence comes first: it qualifies the
 * face, not the verb, and a sentence of its own is a third statement about one
 * moment. It keeps that sentence only when there is no pose and no activity to
 * ride.
 *
 * A posture fact is dropped when another phrase in the BAND already CONTAINS it:
 * a cut states "standing" as a committed fact and the composer writes "standing
 * at the craft services table", and a prompt saying both has told the model to
 * compose the same body twice (#544 D10). Compared against every other phrase in
 * the band rather than against the composer's action text alone, because the
 * scene lowering files the composer's POSE under `subject.body_language` too —
 * the same concept as the cut's posture (`apps/web` `scene-lowering.ts`
 * `actionFacts`) — so a rule that only looked at `subject.pose`/`subject.activity`
 * never saw the phrase that actually repeats it. Containment is the whole test,
 * and it can only ever drop the SHORTER of two phrases: the composer's sentence
 * is not contained in a one-word posture, and two identical values are each
 * other's equal rather than each other's container, so neither is lost.
 */
function writePose(claims: readonly ImagePositiveClaim[], context: EmitContext): GroupSentence[] {
  const sentences: GroupSentence[] = [];
  const register = context.state.register;
  for (const claim of withConcept(claims, "scene.possession", "scene.staging")) {
    const rendered = asRendered(context, claim);
    if (rendered !== null) sentences.push(rendered);
  }
  for (const group of bySubject(claims)) {
    const voice = voiceOf(context, group.ref);
    const posture = withConcept(group.claims, "subject.body_language");
    const posing = withConcept(group.claims, "subject.pose");
    const acting = withConcept(group.claims, "subject.activity");
    const expressions = withConcept(group.claims, "subject.expression");
    const posingParts = valuesOf(posing);
    const actingParts = valuesOf(acting);
    const spoken = [...valuesOf(posture), ...posingParts, ...actingParts].map((entry) => entry.toLowerCase());
    const kept = posture.filter((claim) => {
      const word = lowerLead(describe(claim.value)).toLowerCase();
      if (word.length === 0) return false;
      // WORD boundaries, not letters. A substring test read "sitting" out of
      // "babysitting a child" and "standing" out of "understanding the
      // assignment", dropped the required posture as already expressed, and
      // attributed it to a sentence that never said it — so the render lost the
      // posture and reported it as carried.
      const stated = wordPattern(word);
      return !spoken.some((entry) => entry !== word && stated.test(entry));
    });
    const poseParts = [...valuesOf(kept), ...posingParts];
    const worn = valuesOf(expressions).map((entry) => `a ${entry} expression`);
    const tail = worn.length === 0 ? "" : `, with ${listWords(worn)}`;
    // The pose leads where there is one; with nothing but an activity, the
    // activity is the first sentence and carries the expression instead.
    const leading = poseParts.length > 0 ? poseParts : actingParts;
    if (leading.length > 0) {
      sentences.push({
        text: bandSentence(register, voice, "state", `${listWords(leading)}${tail}`),
        // Every posture claim, skipped ones included: a posture the composer's
        // own text already contains is ABSORBED by this sentence, not lost, and
        // recording it anywhere else would say the render dropped it. The
        // activity claims belong to whichever sentence actually spoke them, so
        // each claim is attributed exactly once.
        claims: poseParts.length > 0 ? [...posture, ...posing, ...expressions] : [...posture, ...acting, ...expressions],
      });
    } else if (worn.length > 0) {
      sentences.push({ text: bandSentence(register, voice, "expression", listWords(worn)), claims: expressions });
    }
    if (poseParts.length > 0 && actingParts.length > 0) {
      sentences.push({ text: bandSentence(register, voice, "state", listWords(actingParts)), claims: acting });
    }
  }
  for (const claim of withConcept(claims, "relation.holds", "relation.contact", "relation.acts_on")) {
    const rendered = asRendered(context, claim);
    if (rendered !== null) sentences.push(rendered);
  }
  return sentences;
}

/**
 * The setting band's own order: the place, then what is in it, then the light on
 * it — lighting last, because it is a fact about everything the sentences before
 * it just described.
 */
const SETTING_ORDER: readonly ImageConceptId[] = [
  "location.identity",
  "location.kind",
  "location.geometry",
  "location.presentation",
  "location.contents",
  "location.occupancy",
  "location.signage",
  "item.identity",
  "item.form",
  "item.material",
  "item.color",
  "item.part",
  "item.marking",
  "item.condition",
  "item.contents",
  "item.configuration",
  "item.presentation",
  "relation.located_at",
  "relation.placement",
  "relation.contains",
  "relation.attached_to",
  "location.lighting",
  "camera.lighting",
];

/**
 * The concepts a "Place her in …" sentence may be built from: the ones that name
 * the PLACE itself.
 *
 * An item on the table and a sign on the wall are in the setting band and are
 * not somewhere a person is put, so they keep their own sentences; so does the
 * occupancy, which describes who else the room holds.
 */
const PLACE_CONCEPTS: readonly ImageConceptId[] = [
  "location.identity",
  "location.kind",
  "location.geometry",
  "location.contents",
];

/** Whether a setting phrase opens with an article, which is what "Place her in …" needs. */
const OPENS_WITH_ARTICLE = /^(?:an?|the)\s/iu;

/**
 * The setting band: the place, and then everything standing in it (#549).
 *
 * In the imperative register the FIRST place sentence becomes the instruction
 * that puts the subject there — "Place her in a warm lounge …" — and every later
 * one keeps its descriptive form, because two "Place her in …" sentences would
 * put one person in two rooms. Where the phrase does not open with an article,
 * or where there is no sole subject to place, the band labels the setting
 * instead: "The setting: a lamplit study, rain streaking the tall window."
 *
 * The descriptive register emits exactly what each claim rendered, as it always
 * did.
 */
function writeSetting(claims: readonly ImagePositiveClaim[], context: EmitContext): GroupSentence[] {
  const ranked = [...claims].sort(
    (left, right) => rankOf(SETTING_ORDER, left.concept) - rankOf(SETTING_ORDER, right.concept),
  );
  // The PLACE is a claim about the location entity, which carries no subject
  // ref. A `location.contents` claim filed on a subject is scenery beside that
  // person — a coat over the chair the projection routed to the setting band —
  // and "The setting: grey wool coat." would put the whole scene inside a coat.
  // Such a claim keeps its own sentence, whichever sorts first.
  const place =
    context.state.register === "imperative"
      ? (ranked.find((claim) => claim.subjectRef === undefined && PLACE_CONCEPTS.includes(claim.concept)) ?? null)
      : null;
  const voice = context.state.soleVoice;
  const sentences: GroupSentence[] = [];
  for (const claim of ranked) {
    if (claim === place) {
      const text = lowerLead(describe(claim.value).trim());
      sentences.push({
        text: sentence(
          voice !== null && OPENS_WITH_ARTICLE.test(text) ? `Place ${them(voice)} in ${text}.` : `The setting: ${text}.`,
        ),
        claims: [claim],
      });
      continue;
    }
    const rendered = asRendered(context, claim);
    if (rendered !== null) sentences.push(rendered);
  }
  return sentences;
}

/** A band that emits its claims one sentence each, in a stated concept order. */
function writeOrdered(order: readonly ImageConceptId[]) {
  return (claims: readonly ImagePositiveClaim[], context: EmitContext): GroupSentence[] => {
    const ranked = [...claims].sort((left, right) => rankOf(order, left.concept) - rankOf(order, right.concept));
    const sentences: GroupSentence[] = [];
    for (const claim of ranked) {
      const rendered = asRendered(context, claim);
      if (rendered !== null) sentences.push(rendered);
    }
    return sentences;
  };
}

/** A concept's place in a band's own order; anything unlisted keeps the program's order, last. */
function rankOf(order: readonly ImageConceptId[], concept: ImageConceptId): number {
  const found = order.indexOf(concept);
  return found === -1 ? order.length : found;
}

/** Every band's writer. Bands not listed here emit their claims in program order. */
const BAND_WRITERS: Readonly<Record<EmissionGroup, (claims: readonly ImagePositiveClaim[], context: EmitContext) => GroupSentence[]>> = {
  binding: writeBinding,
  // The delta reads change, then what the change may not touch, then the
  // canvas permission, then any lettering the render must spell.
  change: writeOrdered([
    "operation.change",
    "operation.preserve",
    "operation.geometry",
    "operation.literal_text",
    "raw.text",
  ]),
  build: writeBuild,
  wardrobe: writeWardrobe,
  exposure: writeExposure,
  pose: writePose,
  // Where the camera stands, then what its own frame holds.
  capture: writeOrdered([
    "scene.capture_mode",
    "camera.framing",
    "camera.distance",
    "camera.angle",
    "camera.height",
    "camera.motion",
    "viewer.body_geometry",
    "viewer.appearance",
    "viewer.intimate_anatomy",
  ]),
  setting: writeSetting,
  mood: writeOrdered(["scene.mood"]),
  style: writeOrdered(["style.medium", "style.descriptor", "style.quality"]),
  close: writeOrdered(["operation.subject_count"]),
};

/**
 * The surviving claims as grouped prose (#544 F10).
 *
 * Runs AFTER fitting, over the claims whose segments survived it, so what a
 * budget squeeze keeps or drops is decided over the same per-claim units as
 * before and grouping only changes how the survivors are said. A band that
 * merges claims rebuilds its sentence from their values; every other band reuses
 * the text its claims already rendered, which is what keeps a segment the hard
 * ceiling COMPRESSED from being silently restored to full length.
 *
 * Each emitted sentence becomes one segment carrying the claims it absorbed, so
 * `joinImagePromptSegments(segments)` is still exactly the compiled text and
 * `source` still names the semantic units behind every sentence a provider
 * receives. Kind, mandatory and priority are inherited from the absorbed
 * segments — the strongest claim wins, because a sentence containing a mandatory
 * clause is mandatory.
 */
export function groupedSegments(
  claims: readonly ImagePositiveClaim[],
  state: RenderState,
  fitted: readonly ImagePromptSegment[],
): ImagePromptSegment[] {
  const rendered = new Map<string, ImagePromptSegment>();
  for (const segment of fitted) {
    if (segment.source !== undefined) rendered.set(segment.source, segment);
  }
  const kept = claims.filter((claim) => rendered.has(claim.id));
  const context: EmitContext = { state, rendered };
  const segments: ImagePromptSegment[] = [];
  for (const band of EMISSION_ORDER) {
    const banded = kept.filter((claim) => groupOfClaim(claim) === band);
    if (banded.length === 0) continue;
    for (const written of BAND_WRITERS[band](banded, context)) {
      const parts = written.claims.flatMap((claim) => {
        const part = rendered.get(claim.id);
        return part === undefined ? [] : [part];
      });
      const first = parts[0];
      if (first === undefined || written.text.trim().length === 0) continue;
      segments.push({
        kind: first.kind,
        text: written.text,
        mandatory: parts.some((part) => part.mandatory),
        priority: Math.max(...parts.map((part) => part.priority)),
        source: written.claims.map((claim) => claim.id).join("+"),
      });
    }
  }
  return segments;
}
