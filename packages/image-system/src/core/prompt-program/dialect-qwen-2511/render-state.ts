import { imagePronounWords, type ImagePronounWords, label } from "../dialect-qwen-prose";
import type { ImageDialectPositiveInput, ImageDialectReference, ImagePromptRegister } from "../dialects";
import type { ImageSubjectPronounSet } from "../world-digest";

// Per-pass voice selection and reference-slot accounting. The dialect entrypoint
// creates fresh mutable state for every pass; other stages do not own its lifetime.

/**
 * One subject's names: how the binding sentence introduces them, and how every
 * later sentence refers back.
 *
 * The old rule was "never a pronoun", on the sound reasoning that a dialect
 * guessing a gender would be asserting something the digest never stated. The
 * digest now states it — `entityPronouns`, derived by the application from the
 * character's own identity facts — so the rule can become "never GUESS a
 * pronoun", which is what the repetition defect needed: a representative scene
 * named one character 28 times, and the display name is, in the
 * fictional-celebrity workflow, a real person's name sitting beside a reference
 * photograph as a competing identity cue.
 *
 * Three ways to be named, in order:
 *
 * - the display LABEL, when the application supplied one;
 * - the reference BINDING — "the woman in Image 1" — when it did not, which is
 *   the ordinary scene case, because the scene lane omits labels for
 *   reference-anchored subjects;
 * - "the subject", when there is neither.
 *
 * `pronouns` is null in three cases, and each is a pronoun that would not
 * resolve. The digest stated NO SET, so any pronoun would be a guess. The set is
 * AMBIGUOUS: two `she_her` subjects in one cast make "she" unresolvable, so both
 * keep their introductions. Or nothing INTRODUCES them — a cast member with no
 * identity image of their own is never named by the binding sentence, and "she"
 * about a person the prompt never named refers to nobody. A prompt that binds
 * the wrong body to the wrong clause is worse than a repetitive one.
 */
export interface SubjectVoice {
  /** How the binding sentence names them — the introduction plus their image. */
  readonly binding: string;
  /** How a later sentence names them when no pronoun may be used. */
  readonly introduction: string;
  /**
   * How an ASSIGNMENT names them — the label, or the indefinite noun their
   * pronoun set implies ("a woman", "a man", "a person").
   *
   * Separate from {@link SubjectVoice.introduction} because an assignment is the
   * one place the introduction cannot be used: for a label-less subject the
   * introduction IS "the woman in Image 1", so "Image 1 shows the woman in
   * Image 1" defines the image by itself. The indefinite form says what the
   * picture holds without pointing back at it, and every later sentence still
   * uses the definite introduction — unambiguous exactly when it matters, since
   * two subjects sharing a pronoun set is the case where `pronouns` is null and
   * both keep their introductions.
   */
  readonly indefinite: string;
  /**
   * The display name the projection supplied, or null where it supplied none —
   * the ordinary scene case, since the lane omits labels for reference-anchored
   * subjects.
   *
   * Carried beside the four rendered spellings because a sentence sometimes has
   * to know WHICH of them it is holding: "Use the woman shown in Images 1 and 2"
   * takes no comma and "Use Wren, shown in Images 1 and 2," takes two, and only
   * the presence of a name tells them apart ({@link bindingSentence}).
   */
  readonly name: string | null;
  /**
   * The bare noun the pronoun set implies — "woman", "man", "person" — with no
   * article and no image number.
   *
   * The one naming a grouped binding needs and none of the others give: the
   * definite "the woman" for the sentence that introduces one person shown in
   * several images, and "the same woman" for a view slot the lane described in
   * no words of its own.
   */
  readonly noun: string;
  /**
   * Null when the digest stated no set, when the set is shared in this cast, or
   * when no sentence in this prompt introduces them (see {@link subjectVoices}).
   */
  readonly pronouns: ImagePronounWords | null;
}

/**
 * The label the SUBJECT PROJECTION writes for a person the application named
 * nothing — a neutral noun rather than a database id, because
 * `ImageEntityDigest.label` is a required string and a handle may never reach a
 * provider (`apps/web` `contracts/images/subject-digest.ts`).
 *
 * Recognised here because the scene lane deliberately supplies no label for a
 * reference-anchored subject (`CHARACTER_LANE_SUBJECT_NAMING.scene`, #544 F2),
 * and the projection's placeholder then arrives at this dialect as though it
 * were a name — which is how a whole scene compiled "The subject standing with
 * the subject's back against the viewer's chest" beside a numbered photograph of
 * the person it had declined to name.
 *
 * A dialect reading a placeholder is a SEAM rather than a design: the honest
 * shape is a label the projection may leave unset, and this recognises the
 * convention that projection documents until there is one.
 */
export const UNNAMED_SUBJECT_LABEL = "the subject";

/** The subject's own name, or null when the projection had none to give. */
export function subjectName(input: ImageDialectPositiveInput, ref: string): string | null {
  const name = label(input, ref);
  return name === null || name.toLowerCase() === UNNAMED_SUBJECT_LABEL ? null : name;
}

/** The subject pronoun, or the introduction when none may be used. */
export function they(voice: SubjectVoice | null): string {
  return voice?.pronouns?.subject ?? voice?.introduction ?? "the subject";
}

/** The possessive determiner: "her", or "Wren's" when no pronoun may be used. */
export function their(voice: SubjectVoice | null): string {
  const pronouns = voice?.pronouns;
  if (pronouns !== null && pronouns !== undefined) return pronouns.possessive;
  return `${voice?.introduction ?? "the subject"}'s`;
}

/** The object pronoun, or the introduction. */
export function them(voice: SubjectVoice | null): string {
  return voice?.pronouns?.object ?? voice?.introduction ?? "the subject";
}

/** The independent possessive: "hers", or "Wren's". */
export function theirs(voice: SubjectVoice | null): string {
  return voice?.pronouns?.independent ?? `${voice?.introduction ?? "the subject"}'s`;
}

/**
 * Verb agreement. `they_them` takes the plural form for a single person, which
 * is the one place a pronoun set changes anything but a pronoun.
 */
export function agree(voice: SubjectVoice | null, singular: string, plural: string): string {
  return voice?.pronouns?.plural === true ? plural : singular;
}

/**
 * The PRIMARY identity image of this subject — their first identity slot in
 * SEND order — or null when the payload carries none (#546).
 *
 * Send order rather than array order, because a lane may hand the compile its
 * slots in any order (the reference plan is a set of numbered positions, not a
 * list) and the number this returns is the one every later sentence cites: the
 * introduction "the woman in Image 1", and the face-visibility anchor's "from
 * Image N". A reference sheet's second view of one person is a support image,
 * never the picture the prompt points at for a face.
 */
export function identitySlotFor(input: ImageDialectPositiveInput, ref: string | undefined): ImageDialectReference | null {
  if (ref === undefined) return null;
  let primary: ImageDialectReference | null = null;
  for (const slot of input.references) {
    if (slot.role !== "identity" || slot.subjectRef !== ref) continue;
    if (primary === null || slot.position < primary.position) primary = slot;
  }
  return primary;
}

/**
 * Every subject this compile may name, with the pronoun ambiguity already
 * resolved.
 *
 * Built from the CLAIMS rather than from `entityPronouns` alone: a subject the
 * program states facts about must be nameable whether or not the application
 * had a pronoun set for them, and a set for somebody with no claims names
 * nobody in this prompt.
 */
export function subjectVoices(input: ImageDialectPositiveInput): Map<string, SubjectVoice> {
  const refs: string[] = [];
  for (const claim of input.claims) {
    if (claim.subjectRef === undefined || !claim.concept.startsWith("subject.")) continue;
    if (!refs.includes(claim.subjectRef)) refs.push(claim.subjectRef);
  }
  for (const slot of input.references) {
    if (slot.role !== "identity" || slot.subjectRef === undefined) continue;
    if (!refs.includes(slot.subjectRef)) refs.push(slot.subjectRef);
  }
  // A set two subjects share cannot resolve a pronoun back to one of them.
  const shared = new Set<ImageSubjectPronounSet>();
  const seen = new Set<ImageSubjectPronounSet>();
  for (const ref of refs) {
    const set = input.entityPronouns?.[ref];
    if (set === undefined) continue;
    if (seen.has(set)) shared.add(set);
    seen.add(set);
  }
  const voices = new Map<string, SubjectVoice>();
  for (const ref of refs) {
    const set = input.entityPronouns?.[ref];
    const words = set === undefined ? null : imagePronounWords(set);
    const name = subjectName(input, ref);
    const slot = identitySlotFor(input, ref);
    const noun = words?.noun ?? "person";
    const introduction = name ?? (slot === null ? UNNAMED_SUBJECT_LABEL : `the ${noun} in Image ${slot.position}`);
    voices.set(ref, {
      introduction,
      indefinite: name ?? (slot === null ? UNNAMED_SUBJECT_LABEL : `${/^[aeiou]/iu.test(noun) ? "an" : "a"} ${noun}`),
      binding: name !== null && slot !== null ? `${name} in Image ${slot.position}` : introduction,
      name,
      noun,
      // A pronoun needs an INTRODUCTION to refer back to, and on this endpoint
      // the introduction is the binding sentence — which introduces exactly the
      // subjects an identity image in the payload shows. A cast member with no
      // image of their own is never introduced by any sentence, so "she" there
      // would refer to somebody the prompt has not named; they keep their
      // display name, which is the one thing that can still tell them apart.
      pronouns: set !== undefined && !shared.has(set) && slot !== null ? words : null,
    });
  }
  return voices;
}

/** Per-compile render state. Created fresh in `compilePositive`, never shared. */
export interface RenderState {
  lockEmitted: boolean;
  /**
   * The claim id whose segment carries the binding sentence — how the emission
   * pass finds it again after fitting, structurally rather than by matching text
   * (the segments carry the claim id as `source`).
   */
  lockClaimId: string | null;
  readonly takenSlots: Set<number>;
  /**
   * The send slot each `operation.reference_role` claim resolved to.
   *
   * Recorded during rendering because {@link claimSlot} CONSUMES a slot, so the
   * emission pass cannot ask the same question a second time and get the same
   * answer.
   */
  readonly slots: Map<string, ImageDialectReference>;
  readonly voices: Map<string, SubjectVoice>;
  /** The one subject, when there is exactly one — who a camera or count sentence means. */
  readonly soleVoice: SubjectVoice | null;
  /** Descriptive or imperative — resolved once per compile by {@link registerFor}. */
  readonly register: ImagePromptRegister;
}

/**
 * The register this compile speaks in: what the caller asked for, or the task's
 * own default (#549).
 *
 * IMPERATIVE on the scene task, because a scene rung carries no change contract
 * — the description IS the instruction — and this endpoint's `prompt` field is
 * documented as "an edit instruction, not merely a scene description". A
 * description of a woman in a lounge, handed to an edit model beside a
 * photograph of her, can be read as a reminder about the picture it was given
 * rather than as the picture to make.
 *
 * DESCRIPTIVE everywhere else, because every other task on this endpoint states
 * its own change contract ("Make exactly this change: …"), and a prompt whose
 * instruction is already explicit does not need a second imperative voice
 * competing with it: the rest of that prompt is the unchanged context the change
 * happens to.
 */
export function registerFor(input: ImageDialectPositiveInput): ImagePromptRegister {
  return input.register ?? (input.operation.task === "scene" ? "imperative" : "descriptive");
}
