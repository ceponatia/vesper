import type { ImageReferenceRole } from "../../capabilities/image-model-capabilities";
import { capitalize, listWords } from "../dialect-qwen-prose";
import { bodyReferenceInstruction, type ImageDialectPositiveInput, type ImageDialectReference } from "../dialects";
import type { ImageObscuredFace } from "../scene-facts";
import { type RenderState, type SubjectVoice, their, them, UNNAMED_SUBJECT_LABEL } from "./render-state";

// Numbered reference assignments and identity/appearance binding for Qwen 2511.
// A subject is bound to its final payload slots, never the lane's requested order.

/**
 * The single-reference binding's PRESERVE half — what the reference image is
 * authoritative for, and nothing else.
 *
 * Hair and body proportions left the lock (#544 F4, owner decision): the
 * photograph carries the face, the skin tone and the apparent age, and the TEXT
 * is authoritative for hair, build, wardrobe and pose. The old lock claimed hair
 * and proportions and was then followed by hair colour, length, arrangement and
 * musculature stated as bare facts, with nothing to tell a reminder from an
 * override.
 *
 * A CLAUSE rather than a whole sentence, because the sentence is no longer
 * constant: it names the subject, the image number and — once a pronoun set
 * reaches the digest — a possessive. What stays fixed, and what a test or a
 * downstream reader can pin, is the preserve set itself.
 */
export const QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK = "face, skin tone and apparent age exactly as shown.";

/**
 * See {@link QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK} — same contract, the
 * multi-reference spelling, which binds each person to their OWN numbered image.
 *
 * Deliberately NOT a superstring of the single clause. The two spellings are how
 * a reader tells which binding a render chose, and a single clause contained
 * inside the multi one would make "this render did not take the multi form"
 * unassertable.
 */
export const QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK =
  "keep each person's face, skin tone and apparent age exactly as their own image shows.";

/**
 * See {@link QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK} — same contract, the
 * spelling for ONE person shown in SEVERAL images (#546).
 *
 * "exactly as shown" cannot be said of two photographs: they show the same
 * woman from different angles, and asking for exactness against both is asking
 * for a contradiction the model resolves by picking one. Consistency across the
 * set is the honest instruction, and it is what a reference sheet is for.
 *
 * Contained in neither other clause and containing neither, for the same reason
 * they do not contain each other: which binding a render chose has to stay
 * assertable from the text.
 */
export const QWEN_2511_GROUPED_REFERENCE_IDENTITY_LOCK =
  "face, skin tone and apparent age consistent with these references.";

/**
 * The single-reference preserve clause for a reference whose APPEARANCE
 * REVISION says it depicts the very appearance this render is drawing (issue
 * #551) — the same act of binding one person to one photograph, over the wider
 * preserve set a provably current photograph can carry.
 *
 * Hair and build left the ordinary lock because a photograph of unknown age
 * cannot be trusted for them (#544 F4): the old lock claimed them and was then
 * followed by hair colour, length, arrangement and musculature stated as bare
 * facts, with nothing to tell a reminder from an override. That argument is
 * about AGE, not about hair — and it stops applying when the reference was
 * drawn from this render's own appearance. The seam then drops those facts from
 * the text as redundant
 * (`QWEN_2511_CURRENT_LOOK_AUTHORITY_ASPECTS`, `server/images/packs-qwen-2511.ts`),
 * so the ambiguity the ordinary lock avoids cannot arise here: there is no
 * second statement for this clause to contradict.
 *
 * Contained in none of the other clauses and containing none, for the reason
 * they do not contain each other: which contract a render compiled under has to
 * stay assertable from the text.
 */
export const QWEN_2511_SINGLE_REFERENCE_CURRENT_LOOK_LOCK =
  "face, skin tone, apparent age, hair and build exactly as shown.";

/**
 * See {@link QWEN_2511_SINGLE_REFERENCE_CURRENT_LOOK_LOCK} — the same wider
 * preserve set in the multi-reference spelling, taken only when EVERY person in
 * the picture is bound to a current reference. One clause covers the whole cast,
 * so a single stale anchor drops it for everyone: a set that claimed hair "as
 * their own image shows" about somebody whose image predates their haircut is
 * the exact wrong instruction, and the cast members with current references lose
 * nothing they would not also have lost before this contract existed.
 */
export const QWEN_2511_MULTI_REFERENCE_CURRENT_LOOK_LOCK =
  "keep each person's face, skin tone, apparent age, hair and build exactly as their own image shows.";

/**
 * See {@link QWEN_2511_SINGLE_REFERENCE_CURRENT_LOOK_LOCK} — the same wider
 * preserve set for ONE person shown in SEVERAL images, which asks for
 * consistency across them rather than exactness against any one of them (#546).
 */
export const QWEN_2511_GROUPED_REFERENCE_CURRENT_LOOK_LOCK =
  "face, skin tone, apparent age, hair and build consistent with these references.";

/**
 * What the prompt says when the reference is provably NOT current (issue #551):
 * the image stays the identity, and the text takes the aspects a photograph of
 * unknown age cannot vouch for.
 *
 * A sentence of its own, after the lock rather than inside it, for the reason
 * the face-visibility adaptation is: the lock states the preserve set, and a
 * correction to which source owns what is a different claim that a reader — and
 * a budget squeeze — must be able to tell apart from it.
 *
 * "has changed" is said of the APPEARANCE, never of the hair. The revision is a
 * digest over the whole registry-backed appearance, so the only thing it
 * licenses is that something moved; "take hair and build from this prompt's
 * description" is then an authority instruction rather than a claim that either
 * one did. "wherever it gives one" is the same honesty about the other end: a
 * budget squeeze can drop an optional hair fact, and a render told to follow a
 * description that is no longer there must fall back to the photograph rather
 * than to nothing.
 */
export const QWEN_2511_APPEARANCE_MOVED_NOTICE =
  "appearance has changed since that image, so take hair and build from this prompt's description wherever it gives one.";

/**
 * See {@link QWEN_2511_APPEARANCE_MOVED_NOTICE} — the spelling for one person
 * shown in several images, none of which is current.
 */
export const QWEN_2511_GROUPED_APPEARANCE_MOVED_NOTICE =
  "appearance has changed since those images, so take hair and build from this prompt's description wherever it gives one.";

/**
 * Retained aliases. Hair is no longer in either preserve set, so a cast member
 * whose headwear hides their hair needs no separate spelling — the lock never
 * asks for hair back. `subject.hair_concealment` still states the concealment in
 * its own sentence, which is the claim that actually keeps hair off the render.
 *
 * @deprecated Use {@link QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK}; identical bytes.
 */
export const QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK_HAIR_CONCEALED = QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK;

/**
 * @deprecated Use {@link QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK}; identical bytes.
 */
export const QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK_HAIR_CONCEALED = QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK;

/**
 * The final send slot a reference claim names, or null when planning trimmed it.
 *
 * Matched against `input.references` — the post-planning, post-trimming send
 * order — because the prompt must never number an image the payload does not
 * carry (plan step 12). Strict on `subjectRef`: falling back to "any slot with
 * this role" could bind the wrong person to a number, which is worse than the
 * refusal the null produces. Matched slots are consumed so two references
 * sharing a role and subject (a face crop and a body shot) each name their own
 * position.
 */
export function claimSlot(
  input: ImageDialectPositiveInput,
  state: RenderState,
  role: ImageReferenceRole,
  subjectRef: string | undefined,
): ImageDialectReference | null {
  for (const slot of input.references) {
    if (state.takenSlots.has(slot.position)) continue;
    if (slot.role !== role || slot.subjectRef !== subjectRef) continue;
    state.takenSlots.add(slot.position);
    return slot;
  }
  return null;
}

/**
 * One numbered assignment for a NON-identity role, in the family's "identify
 * each image and its purpose" shape.
 *
 * Identity slots are absent by design: they are named inside the binding
 * sentence now ({@link bindingSentence}), because "Image 1 is the identity
 * reference" followed by "Image 1 shows Katelyn Nacon" was two sentences saying
 * one thing, and the display name in the second was a competing identity cue.
 *
 * Null for the structural control roles: 2511's probed schema has no structural
 * input, so a mask or depth map could only travel through the content `image`
 * array — where the model would DEPICT it rather than obey it, and a prompt
 * claiming otherwise would assert a transport this endpoint does not have. The
 * null drops the claim, and the operation kind's mandatory floor turns that into
 * a refusal before provider spend.
 */
export function referenceAssignment(
  role: ImageReferenceRole,
  position: number,
  subjectLabel: string | null,
  description: string | undefined,
): string | null {
  // The slot's own qualifier, when the lane supplied one — what keeps a second
  // image of one person from reading as a second person. Appended rather than
  // substituted so an undescribed slot compiles the sentence it always did.
  const qualified = (subject: string): string => (description === undefined ? subject : `${subject}, ${description}`);
  switch (role) {
    case "identity":
      return `Image ${position} shows ${qualified(subjectLabel ?? "the subject")}.`;
    case "before":
      return `Image ${position} is the image to edit.`;
    case "location":
      return subjectLabel === null
        ? `Image ${position} shows the place.`
        : `Image ${position} shows the place, ${subjectLabel}.`;
    case "style":
      // The style role promises "no subject or object", and saying so is what
      // keeps the model from importing the style image's content.
      return `Image ${position} is the style reference; take only its rendering style.`;
    case "object":
      return `Image ${position} shows ${subjectLabel ?? "an object in the scene"}.`;
    case "outfit":
      return subjectLabel === null
        ? `Image ${position} shows the outfit to wear.`
        : `Image ${position} shows the outfit to wear: ${subjectLabel}.`;
    case "product":
      return subjectLabel === null
        ? `Image ${position} shows the product.`
        : `Image ${position} shows the product, ${subjectLabel}.`;
    case "after_example":
      return `Image ${position} is an example of the desired result, not content to copy.`;
    case "reference":
      // The neutral role makes no semantic claim, so neither does its sentence.
      return `Image ${position} is a reference image.`;
    case "body":
      return bodyReferenceInstruction(position, subjectLabel);
    case "mask":
    case "pose":
    case "depth":
    case "edge":
    case "control":
      return null;
  }
}

/**
 * The cast bound to their images and the preserve set (F2/F4, #546).
 *
 * What this replaced was three sentences: a lock naming a reference, a second
 * sentence assigning that reference to a named person, and a blanket "change
 * only what this instruction requests" that the scene rung then never followed
 * with a change. The preserve set is now the honest one — face, skin tone,
 * apparent age — because those are what a photograph carries; hair, build,
 * wardrobe and pose are the text's, and the old lock claiming them left every
 * later hair or build fact ambiguous between a reminder and an override.
 *
 * Three forms, chosen over the PEOPLE the identity slots show rather than over
 * the slots themselves:
 *
 * - one person, one image — one sentence, "Use the woman in Image 1 as the sole
 *   subject; keep her …";
 * - one person, several images — the images named as a set, each given its own
 *   purpose, and a preserve set asking for consistency across them;
 * - several people — the assignment list, one clause per person, and the
 *   preserve set stated once for everybody.
 *
 * The middle form is why the grouping exists (#546). A reference view enters the
 * send list as a second `identity` slot for the same character, so a woman sent
 * with her anchor and her back view compiled "Image 1 shows a woman, Image 2
 * shows a woman … keep each person's face" — two people, said twice, in the one
 * sentence whose job is to say there is one.
 *
 * A cast member the payload carries NO image of gets a sentence of their own,
 * and the anchored person's clause stops claiming the whole picture. The scene
 * ladder's single-reference rung is exactly this shape — one identity image, two
 * voices — and it used to fall to the several-people form, which promises to
 * keep "each person's face … as their own image shows" about somebody with no
 * image at all: a false identity contract, and the invitation for the one
 * reference to bleed into the person it was never taken of. So the bound person
 * is bound, the rest are said to be described in text, and the count that closes
 * the prompt still says how many people the picture holds.
 *
 * Null when the payload carries no reference at all: this endpoint's whole
 * identity transport IS the reference, and describing a face in prose instead
 * would render a stranger. The null drops a mandatory claim, which refuses the
 * compile before spend.
 */
export function bindingSentence(
  input: ImageDialectPositiveInput,
  state: RenderState,
  identityAssignments: readonly ImageDialectReference[],
): string | null {
  if (input.references.length === 0) return null;
  const groups = identityGroups(identityAssignments);
  const described = textDescribedVoices(state, groups);
  // ONE person, however many images of them the payload carries. Counted over
  // the people rather than over the slots (#546): a subject sent with an anchor
  // and a reference view is one woman in two photographs, and the several-person
  // binding said "each person" about her.
  const sole = groups.length <= 1 && state.voices.size <= 1 && described.length === 0;
  const first = groups[0];
  const open = state.register === "imperative" ? "Create a new scene using" : "Use";
  // One anchored person — alone in the picture, or beside cast members the
  // payload carries no image of. The two differ in ONE phrase: what the bound
  // person is in this picture. Everything else about the clause is the same
  // sentence, because binding one person to one photograph is the same act
  // whether or not somebody else is standing next to them.
  const scope = currentLookLockScope(groups.map(groupPreservation));
  if (first !== undefined && groups.length === 1 && (sole || described.length > 0)) {
    const role = sole
      ? "as the sole subject"
      : `as one of the ${countWord(peopleInPicture(input, state))} people in the picture`;
    const bound = boundGroupSentence(state, first, open, role, scope);
    // Unreachable: a group exists because a slot made it. Answered rather than
    // thrown, because a compile has nothing to gain from an exception here.
    if (bound === null) return null;
    return [bound, ...described.map(unanchoredSentence)].join(" ");
  }
  // The INDEFINITE naming, never the introduction (#544). A label-less subject's
  // introduction is "the woman in Image 1", so introducing them here compiled
  // "Image 1 shows the woman in Image 1" — a sentence that defines the image by
  // itself and tells the model nothing. The indefinite form says what the
  // picture holds; every later sentence still says "the woman in Image 1", which
  // is unambiguous even where two cast members share a pronoun set — that is
  // precisely the case where pronouns are withheld and the introductions stand.
  const assignments = groups.flatMap((group) => {
    const voice = group.subjectRef === undefined ? null : (state.voices.get(group.subjectRef) ?? null);
    const named = voice?.indefinite ?? "the subject";
    const primary = group.slots[0];
    if (primary === undefined) return [];
    if (group.slots.length === 1) {
      return [`Image ${primary.position} shows ${primary.description === undefined ? named : `${named}, ${primary.description}`}`];
    }
    // One clause per PERSON, listing that person's own images (#546). The
    // absolute "with …" rather than a second finite verb, because the clause
    // already carries the lane's own comma'd description and a comma splice
    // beside it would read as a further assignment.
    const purposes = [
      `Image ${primary.position} ${their(voice)} primary identity reference`,
      ...group.slots.slice(1).map((slot) => `Image ${slot.position} ${viewPurpose(slot, voice)}`),
    ];
    return [`Images ${listWords(group.slots.map((slot) => String(slot.position)))} show ${named}, with ${listWords(purposes)}`];
  });
  // A list whose entries carry commas of their own rises to semicolons, and the
  // one-image-each case — every ensemble before reference views existed — keeps
  // the comma list it always compiled.
  const separator = groups.some((group) => group.slots.length > 1) ? "; " : ", ";
  const list = assignments.length === 0 ? "" : `: ${assignments.join(separator)}`;
  // One clause for the whole cast, so the wider preserve set is taken only when
  // EVERY person in it is bound to a reference that still shows them (#551).
  // A mixed cast keeps the ordinary lock and says nothing further: "each
  // person's" is not a place a per-person correction can honestly go, and the
  // people whose references ARE current lose only what they would have lost
  // before this contract existed. `scope` is the SAME verdict
  // `character-prompt-program.ts` reads before it decides whether to drop a
  // subject's hair/build text (`currentLookLockCoversSubject`), computed here
  // from the identical per-group verdicts — one shared answer to "does the
  // emitted lock preserve this cast's hair and build", never two.
  const multiLock =
    scope === "wide" ? QWEN_2511_MULTI_REFERENCE_CURRENT_LOOK_LOCK : QWEN_2511_MULTI_REFERENCE_IDENTITY_LOCK;
  const assigned = `${open} the numbered images as assigned${list}; ${multiLock}`;
  // The preserve set above is scoped by its own wording — "their own image" is
  // said of the people who have one — and the sentences after it say who does
  // not, so nothing in the paragraph promises an image the payload never carried.
  return [assigned, ...described.map(unanchoredSentence)].join(" ");
}

/**
 * ONE anchored person's clause: bound to their image, with the preserve set a
 * photograph of them can carry.
 *
 * `role` is what this person IS in the picture — the sole subject, or one of
 * several people — and it is the only thing that separates a single-subject
 * render from the anchored half of a mixed cast. Passed in rather than derived
 * because only the caller knows about the other voices.
 *
 * Null when the group somehow holds no slot, which cannot happen: a group exists
 * because a slot made it. Answered rather than thrown, per docs/resilience.md.
 */
function boundGroupSentence(
  state: RenderState,
  group: IdentityGroup,
  open: string,
  role: string,
  scope: CurrentLookLockScope,
): string | null {
  const voice = group.subjectRef === undefined ? null : (state.voices.get(group.subjectRef) ?? null);
  const primary = group.slots[0];
  if (primary === undefined) return null;
  // What this person's own references are still authoritative for (#551). A
  // current set earns the wider preserve clause; a set known to be out of date
  // keeps the ordinary one and says so in a sentence of its own; `unknown` —
  // every reference minted before the stamp existed — compiles exactly what this
  // dialect compiled then. `covers` is the shared predicate
  // (`currentLookLockCoversSubject`) that also gates the seam's own text
  // suppression, so this group's hair and build are never dropped from one
  // side and kept in the other: within a single-group render `scope` reduces to
  // this very group's own verdict, and inside a multi-group render it is
  // `"wide"` only when every anchored group in the cast is `matches`.
  const preservation = groupPreservation(group);
  const covers = currentLookLockCoversSubject(scope, preservation);
  if (group.slots.length === 1) {
    const named = voice === null ? `the subject in Image ${primary.position}` : voice.binding;
    const qualified = primary.description === undefined ? named : `${named}, ${primary.description}`;
    const lock = covers ? QWEN_2511_SINGLE_REFERENCE_CURRENT_LOOK_LOCK : QWEN_2511_SINGLE_REFERENCE_IDENTITY_LOCK;
    const keep = `keep ${their(voice)} ${lock}`;
    const moved =
      preservation === "differs" ? ` ${capitalize(their(voice))} ${QWEN_2511_APPEARANCE_MOVED_NOTICE}` : "";
    return state.register === "imperative"
      ? `${open} ${qualified} ${role}. ${capitalize(keep)}${moved}`
      : `${open} ${qualified} ${role}; ${keep}${moved}`;
  }
  // SEVERAL images of one person. The images are named as a set, then each is
  // given its own purpose — the primary is the identity reference and every
  // other one is whatever the lane said it is — and the preserve set asks for
  // consistency ACROSS them, which is the only thing that can be true of two
  // photographs at once.
  const named = voice === null ? UNNAMED_SUBJECT_LABEL : (voice.name ?? `the ${voice.noun}`);
  const images = `Images ${listWords(group.slots.map((slot) => String(slot.position)))}`;
  const shown = voice?.name === null || voice === null ? `${named} shown in ${images}` : `${named}, shown in ${images},`;
  const purposes = [
    `Image ${primary.position} is ${their(voice)} primary identity reference`,
    ...group.slots.slice(1).map((slot) => `Image ${slot.position} ${viewClause(slot, voice)}`),
  ];
  const groupedLock = covers ? QWEN_2511_GROUPED_REFERENCE_CURRENT_LOOK_LOCK : QWEN_2511_GROUPED_REFERENCE_IDENTITY_LOCK;
  const groupedMoved =
    preservation === "differs" ? ` ${capitalize(their(voice))} ${QWEN_2511_GROUPED_APPEARANCE_MOVED_NOTICE}` : "";
  return `${open} ${shown} ${role}. ${purposes.join("; ")}. Keep ${their(voice)} ${groupedLock}${groupedMoved}`;
}

/**
 * The cast members no identity slot shows — the people this prompt describes in
 * words and binds to nothing.
 *
 * Empty whenever any identity slot is UNATTRIBUTED. Such a slot shows somebody
 * and this compile cannot say who, so "X has no reference image" beside it might
 * be a lie about the very person the photograph holds; saying nothing is the
 * honest answer, and it keeps the binding this dialect compiled before the
 * unattributed case existed.
 */
function textDescribedVoices(state: RenderState, groups: readonly IdentityGroup[]): SubjectVoice[] {
  // "Described below, with no image" is a statement relative to somebody who
  // HAS one. With no identity group at all nobody is anchored, and a digest
  // whose references never resolved to a slot is not a cast of text-described
  // people — it is a payload this dialect cannot bind, and the binding says so
  // on its own.
  if (groups.length === 0 || groups.some((group) => group.subjectRef === undefined)) return [];
  const anchored = new Set(groups.map((group) => group.subjectRef));
  const described: SubjectVoice[] = [];
  for (const [ref, voice] of state.voices) {
    if (!anchored.has(ref)) described.push(voice);
  }
  return described;
}

/**
 * One cast member the payload carries no image of, said plainly.
 *
 * The name is what tells them apart, and the naming seam guarantees one: a lane
 * withholds a display name only for a subject the payload actually shows
 * (`CHARACTER_LANE_SUBJECT_NAMING`), so an unanchored member keeps theirs. The
 * nameless fallback is for a digest that arrived without either, where "the
 * other person" is still true and still tells the model where to look for them.
 */
function unanchoredSentence(voice: SubjectVoice): string {
  return `${voice.name ?? "The other person"} has no reference image and is described below.`;
}

/**
 * How many people this instruction says the picture holds — the number the
 * closing sentence states, so the binding cannot contradict it.
 *
 * The operation's own count leads, and the voices are the floor: a digest whose
 * contract undercounts its own cast would otherwise compile "one of the one
 * people in the picture".
 */
function peopleInPicture(input: ImageDialectPositiveInput, state: RenderState): number {
  const stated = input.operation.subjectCount;
  return Number.isFinite(stated) && stated > state.voices.size ? stated : state.voices.size;
}

/**
 * A small count as a word — what a sentence takes, where the closing count
 * sentence takes a numeral ("Exactly 3 people are in the picture").
 *
 * Deliberately different: the close is an ASSERTION about a quantity and reads
 * as one, while "one of the three people in the picture" is a phrase inside a
 * sentence about a person. Beyond the list a numeral is the honest fallback; a
 * cast that large is not a case this endpoint renders.
 */
const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"] as const;

function countWord(count: number): string {
  if (!Number.isInteger(count) || count < 0) return String(count);
  return COUNT_WORDS[count] ?? String(count);
}

/** One person's identity images, primary first — the unit a binding form is chosen over. */
interface IdentityGroup {
  readonly subjectRef: string | undefined;
  readonly slots: ImageDialectReference[];
}

/**
 * The identity slots grouped by the person they show, in send order (#546).
 *
 * An UNATTRIBUTED slot is its own group and never merges with another: two
 * identity images nobody assigned to a subject are not evidence that one person
 * is in both, and the whole point of the grouping is that the prompt stops
 * counting photographs as people.
 */
function identityGroups(slots: readonly ImageDialectReference[]): IdentityGroup[] {
  const groups: IdentityGroup[] = [];
  for (const slot of [...slots].sort((left, right) => left.position - right.position)) {
    const found =
      slot.subjectRef === undefined ? undefined : groups.find((group) => group.subjectRef === slot.subjectRef);
    if (found === undefined) groups.push({ subjectRef: slot.subjectRef, slots: [slot] });
    else found.slots.push(slot);
  }
  return groups;
}

/**
 * How much of a person's appearance their whole identity SET is authoritative
 * for (issue #551) — the weakest verdict among its slots.
 *
 * Only an all-`matches` set is `matches`. Two images of one person are two
 * claims about when she was photographed, and taking the wider preserve set on
 * the strength of the fresher one would ask the model to keep hair "exactly as
 * shown" across a pair of photographs where only one of them shows it. A slot
 * the application said nothing about counts as `unknown`, which is what every
 * render compiled before this contract existed.
 */
function groupPreservation(group: IdentityGroup): "matches" | "differs" | "unknown" {
  // Unreachable — a group exists because a slot made it — and answered as
  // `unknown` rather than as the wider set, because the only way this fails
  // closed is by never claiming currency it has no slot to have learned from.
  if (group.slots.length === 0) return "unknown";
  let verdict: "matches" | "differs" | "unknown" = "matches";
  for (const slot of group.slots) {
    const slotVerdict = slot.preservation ?? "unknown";
    if (slotVerdict === "differs") return "differs";
    if (slotVerdict === "unknown") verdict = "unknown";
  }
  return verdict;
}

/**
 * Whether the render-wide current-look lock this cast produces is `"wide"`
 * (hair and build preserved from the reference, alongside face, skin tone and
 * apparent age) or `"narrow"` (the ordinary preserve set) — the SAME question
 * `bindingSentence` and `boundGroupSentence` each word into a sentence and
 * `character-prompt-program.ts` reads before it drops a subject's optional
 * hair/build text (issue #551 Codex finding).
 *
 * `"wide"` only when every verdict given is `matches` — the lock is one clause
 * for however many people it binds, so a mixed cast (one current reference
 * beside one stale or unknown one) keeps the ordinary lock for EVERYONE, not
 * only the subject whose own reference is current. An empty list is `"narrow"`:
 * there is no anchored subject for a wide lock to be about.
 *
 * Exported so the seam that builds this dialect's digest can compute the exact
 * scope the dialect will emit, from the same per-subject verdicts, rather than
 * re-deriving a mixed-cast rule of its own that could disagree with this one.
 */
export function currentLookLockScope(
  verdicts: readonly ("matches" | "differs" | "unknown")[],
): CurrentLookLockScope {
  return verdicts.length > 0 && verdicts.every((verdict) => verdict === "matches") ? "wide" : "narrow";
}

/** See {@link currentLookLockScope}. */
export type CurrentLookLockScope = "wide" | "narrow";

/**
 * Whether the lock this `scope` produces actually preserves ONE subject's hair
 * and build (issue #551 Codex finding) — the single predicate both sides of
 * the suppression decision must read, so a subject's hair and build are never
 * missing from both the lock and the text at once.
 *
 * `scope` alone would answer this for any subject inside it, because `"wide"`
 * is defined as "every anchored subject is `matches`" — but `subjectVerdict` is
 * still taken and checked, so a caller that computes `scope` over one set of
 * subjects and then asks about a subject outside that set fails closed to the
 * narrow, text-preserving answer instead of trusting a scope that was never
 * about this subject.
 */
export function currentLookLockCoversSubject(
  scope: CurrentLookLockScope,
  subjectVerdict: "matches" | "differs" | "unknown",
): boolean {
  return scope === "wide" && subjectVerdict === "matches";
}

/**
 * What a NON-primary identity image is, in the lane's own words.
 *
 * The lane's `description` is the only text a view carries and is quoted
 * verbatim: the vocabulary that rendered the image is the only thing that can
 * describe it honestly, and a dialect inventing a clause from a role would be
 * guessing at an angle. With no description there is still something true to
 * say — that this is another picture of the same person — which is the whole
 * ambiguity a second identity image creates.
 */
function viewPurpose(slot: ImageDialectReference, voice: SubjectVoice | null): string {
  return slot.description ?? `another reference image of the same ${voice?.noun ?? "person"}`;
}

/**
 * The same purpose as a FINITE clause about the image — what the grouped
 * binding's assignment list says.
 *
 * "Image 2 is seen from behind, the same person." makes the IMAGE the thing
 * seen from behind, which is a sentence about a photograph rather than about
 * the woman in it; the model is being told where to look for her back, and the
 * clause has to name her. So the image SHOWS her, and the lane's own
 * description follows verbatim — the vocabulary that rendered the view is still
 * the only thing that can describe it honestly, and nothing here paraphrases it.
 *
 * With no description the subject drops back out of the clause: the fallback
 * says the image is another reference of the same person, which is a fact about
 * the picture and takes "is".
 */
function viewClause(slot: ImageDialectReference, voice: SubjectVoice | null): string {
  return slot.description === undefined
    ? `is ${viewPurpose(slot, voice)}`
    : `shows ${them(voice)} ${slot.description}`;
}

/**
 * The binding's adaptation for a shot whose subject's face is turned or hidden.
 *
 * The binding and the camera pull against each other, and the binding wins by
 * default: the cheapest way for a model to prove it preserved a face is to show
 * that face, so "keep her face exactly as shown" quietly rotates a character the
 * shot just put back-to-camera. Adapting means naming what to keep when the face
 * is not the evidence, and saying outright that the turn is not on the table.
 *
 * The anchor is per SUBJECT, not per payload — a numbered render can carry
 * Ilsa's identity image and none of Nyx's, and "from Image 2" would then aim
 * Nyx's preservation set at a photograph of Ilsa. With no image of this person
 * in the payload the clause simply drops its "from Image N".
 */
export function faceVisibilitySentence(
  visibility: ImageObscuredFace,
  voice: SubjectVoice | null,
  slot: ImageDialectReference | null,
): string {
  const from = slot === null ? "" : ` from Image ${slot.position}`;
  const opening =
    visibility === "partial"
      ? `${capitalize(their(voice))} face is partly turned from the camera; keep the visible features and skin tone exactly${from}`
      : `${capitalize(their(voice))} face is not visible in this shot; keep ${their(voice)} build and skin tone exactly${from}`;
  return `${opening} and do not rotate ${them(voice)} to face the camera.`;
}
