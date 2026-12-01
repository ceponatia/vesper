import { joinImagePromptSegments, type ImagePromptSegment } from "../render-intent/prompt-segments";
import { imageAppearancePhrase } from "./appearance-phrase";
import { appearanceList, composeAppearance, lowerLead } from "./appearance-prose";
import type { ImageCompiledPositivePrompt, ImageDialectPositiveInput } from "./dialects";
import { capitalize, describe, imagePronounWords, sentence } from "./dialect-qwen-prose";
import type { ImagePositiveClaim } from "./positive-claims";

type Compile = (input: ImageDialectPositiveInput) => ImageCompiledPositivePrompt;

const GENDER_TAG = "attribute:identity.gender";

/**
 * One reference-free portrait, after claim selection. The caller supplies its
 * own per-claim compiler; grouping neither admits facts nor changes reference
 * or negative wording. Each sentence accounts for the claims it expresses.
 */
export function compilePortraitProse(input: ImageDialectPositiveInput, compile: Compile): ImageCompiledPositivePrompt {
  if (input.operation.task !== "portrait" || input.operation.kind !== "generate" ||
      input.operation.subjectCount !== 1 || input.references.length !== 0) return compile(input);

  const age = input.claims.find((claim) => claim.concept === "subject.apparent_age");
  const ref = age?.subjectRef;
  if (!age || ref === undefined) return compile(input);
  const words = input.entityPronouns?.[ref];
  const pronouns = words === undefined ? null : imagePronounWords(words);
  const subject = capitalize(pronouns?.subject ?? "the subject");
  const has = pronouns?.plural === true ? "have" : "has";
  const is = pronouns?.plural === true ? "are" : "is";
  const possessive = capitalize(pronouns?.possessive ?? "the subject’s");
  const wears = pronouns?.plural === true ? "wear" : "wears";
  const name = input.entityLabels[ref]?.trim() || "The subject";
  // Only the introduction uses the name. A residual claim handled by the
  // endpoint (for example a camera constraint) still has an unambiguous label.
  const neutral = { ...input, entityLabels: { ...input.entityLabels, [ref]: "the subject" } };
  const ageClaim = age;

  function group(compiled: ImageCompiledPositivePrompt): ImageCompiledPositivePrompt {
    const byId = new Map(compiled.segments.map((segment) => [segment.source, segment]));
    if (!byId.has(ageClaim.id)) return compiled;
    const selected = input.claims.filter((claim) => claim.subjectRef === ref && byId.has(claim.id));
    const appearance = selected.filter((claim) => claim.concept === "subject.appearance" || claim.concept === "subject.morphology");
    const gender = pronouns?.carriesGender === true ? appearance.find((claim) => claim.semanticTags.includes(GENDER_TAG)) : undefined;
    const hair = appearance.filter((claim) => imageAppearancePhrase(claim.value)?.phrase.group === "hair");
    const heritage = appearance.find((claim) => claim.semanticTags.includes("attribute:identity.heritage") &&
      imageAppearancePhrase(claim.value)?.phrase.group === "other");
    const face = appearance.filter((claim) => {
      const feature = imageAppearancePhrase(claim.value)?.phrase.group;
      return feature === "face" || feature === "skin" || feature === "eyes";
    });
    const body = appearance.filter((claim) => claim !== gender && claim !== heritage && !hair.includes(claim) && !face.includes(claim));
    const wardrobe = selected.flatMap((claim) => {
      if (claim.concept === "subject.wardrobe") return [{ claim, words: describe(claim.value) }];
      if (claim.concept !== "relation.wears" || claim.objectRef === undefined) return [];
      const label = input.entityLabels[claim.objectRef];
      return label === undefined ? [] : [{ claim, words: label }];
    }).filter((entry) => entry.words.trim().length > 0);

    const replacements = new Map<string, ImagePromptSegment | null>();
    const grouped: ImagePromptSegment[] = [];
    const append = (sources: readonly ImagePositiveClaim[], text: string): void => {
      const parts = sources.flatMap((claim) => {
        const part = byId.get(claim.id);
        return part === undefined ? [] : [part];
      });
      const first = parts[0];
      if (!first || !text) return;
      grouped.push({
        ...first,
        text: sentence(text),
        source: sources.map((claim) => claim.id).join("+"),
        mandatory: parts.some((part) => part.mandatory),
        priority: Math.max(...parts.map((part) => part.priority)),
      });
      for (const claim of sources) replacements.set(claim.id, null);
    };

    const descriptors = [
      ...(gender && pronouns ? [`a ${pronouns.noun}`] : []),
      ...(heritage ? [imageAppearancePhrase(heritage.value)?.phrase.fragment ?? ""] : []),
    ].filter((part) => part.length > 0).join(" ");
    const intro = `${capitalize(name)}${descriptors ? `, ${descriptors},` : ""} appears ${describe(ageClaim.value)}`;
    append([ageClaim, ...(gender ? [gender] : []), ...(heritage ? [heritage] : [])], intro);
    for (const category of [body, face, hair]) {
      const description = composeAppearance(category, true);
      if (description) append(category, `${subject} ${has} ${description}`);
    }
    if (wardrobe.length > 0) {
      append(wardrobe.map(({ claim }) => claim), `${subject} ${wears} ${appearanceList(wardrobe.map((entry) => lowerLead(entry.words)))}`);
    }
    for (const claim of selected) {
      const source = byId.get(claim.id);
      if (source === undefined) continue;
      if (claim.concept === "subject.hair_concealment") {
        replacements.set(claim.id, { ...source, text: `${possessive} hair is fully covered by the headwear; no hair is visible.` });
      } else if (claim.concept === "subject.exposure") {
        const value = describe(claim.value);
        if (value) replacements.set(claim.id, { ...source, text: sentence(`${subject} ${is} ${value}`) });
      }
    }
    const segments = compiled.segments.flatMap((segment) => {
      const id = segment.source;
      if (id === undefined) return [segment];
      if (id === ageClaim.id) return grouped;
      const replacement = replacements.get(id);
      if (replacement !== undefined) return replacement === null ? [] : [replacement];
      // Leave wording outside the grouped bands with the endpoint.
      return [segment];
    });
    return { ...compiled, segments, text: joinImagePromptSegments(segments) };
  }

  // Try the emitted prose before spending optional claims on an advisory, and
  // never expand a provider hard limit or silently restore a compressed claim.
  const { recommendedCharacters, maxCharacters } = input.budget;
  if (maxCharacters === undefined && recommendedCharacters !== undefined) {
    const dry = { ...neutral };
    delete dry.sink;
    const trial = group(compile({ ...dry, budget: {} }));
    if (trial.text.length <= recommendedCharacters) return group(compile({ ...neutral, budget: {} }));
  }
  const fitted = compile(neutral);
  const writing = group(fitted);
  if (maxCharacters !== undefined && (writing.text.length > maxCharacters ||
      fitted.segments.some((segment) => segment.text.endsWith("…")))) return compile(input);
  return writing;
}
