import { buildImageWorldDigest, type ImageSubjectDigest, type ImageWorldFact } from "@vesper/image-system/authoring";
import { describe, expect, it } from "vitest";
import { visualAttentionContextFixture, visualAttentionSnapshotFixture } from "../affordances/recognition";
import { crookedNoseAttributes, freckleClusterFact, missingFingerState, projectFixture } from "../appearance-features";
import type { AttributeValue } from "../attributes";
import { FULLY_COVERED } from "../items/visibility";
import { realizeBody } from "../species";
import { adaptProjectedAppearanceTruth } from "../visual-state";
import type { CharacterSubjectSources } from "./character-adapter";
import {
  assembleCharacterWorldDigest,
  characterChangeContract,
  characterPortraitImageOperation,
  characterSceneImageOperation,
  characterVariantImageOperation,
  type CharacterCameraAssemblyInput,
} from "./character-digest";
import { standaloneCharacterReadToken } from "./subject-digest";
import { IMAGE_SUBJECT_ANATOMY_OUT_OF_VIEW } from "./subject-reveal";
import { buildVisualImageDigest, type VisualImageDigest } from "./visual-digest";

/**
 * The character world-digest assembly — the glue between the adapter stack and
 * `buildImageWorldDigest`, and nothing below it. The adapter's own behavior
 * (value resolution, the age floor, exposure claims) is `subject-digest.test.ts`'s;
 * what has to be true HERE is the three properties the glue alone can lose:
 * an assembly is deterministic and mints the token the standalone lanes already
 * mint, the adapter's fail-closed records survive the trip into the built
 * digest, and an edit's preserve set is derived rather than "everything".
 */

const FEATURES = adaptProjectedAppearanceTruth(
  projectFixture({
    attributes: crookedNoseAttributes(),
    locatedFacts: [freckleClusterFact()],
    anatomy: [missingFingerState()],
  }),
);
const SUBJECT = FEATURES[0]?.subjectId ?? "";
const REVISION = "2026-08-30T00:00:00.000Z";
const AGE: AttributeValue = { id: "identity.apparent_age", value: "late_twenties", source: "creation" };
const REQUIRED_APPEARANCE: readonly AttributeValue[] = [
  { id: "identity.gender", value: "female", source: "creation" },
  { id: "skin.tone", value: "light", source: "creation" },
  { id: "hair.color", value: "platinum", source: "creation" },
  { id: "hair.length", value: "shoulder_length", source: "creation" },
  { id: "eyes.color", value: "blue", source: "creation" },
  { id: "face.shape", value: "oval", source: "creation" },
  { id: "build.frame", value: "slight", source: "creation" },
  { id: "build.weight_presentation", value: "average", source: "creation" },
];

function visualDigest(): VisualImageDigest {
  return buildVisualImageDigest({
    snapshot: visualAttentionSnapshotFixture([...FEATURES]),
    context: visualAttentionContextFixture("image", { framing: { status: "known", value: "full_figure" } }),
  });
}

function joinedSources(): Readonly<Record<string, CharacterSubjectSources>> {
  return {
    [SUBJECT]: {
      attributes: [...REQUIRED_APPEARANCE, ...crookedNoseAttributes(), AGE],
      locatedFacts: [freckleClusterFact()],
      anatomy: [missingFingerState()],
      exposure: FULLY_COVERED,
    },
  };
}

describe("assembleCharacterWorldDigest", () => {
  /**
   * Retry-same-composition for characters: two assemblies of the same values
   * must build byte-equal digests (one fingerprint), and a single-character
   * standalone read must mint EXACTLY the token `standaloneCharacterReadToken`
   * mints — the avatar and variant lanes already store that token, so an
   * assembly that derived a different one would invalidate every stored
   * composition at cutover. Kills a map-ordered or freshly-salted read.
   */
  it("assembles deterministically and mints the standalone token the lanes already use", () => {
    const digest = visualDigest();
    const assemble = (): ReturnType<typeof assembleCharacterWorldDigest> =>
      assembleCharacterWorldDigest({
        digest,
        sources: joinedSources(),
        operation: characterPortraitImageOperation(),
        read: {
          kind: "standalone_character",
          characters: [{ characterId: SUBJECT, revision: REVISION }],
        },
      });
    const first = assemble();
    const second = assemble();
    expect(first.missingRequired).toEqual([]);

    const builtA = buildImageWorldDigest(first.input);
    const builtB = buildImageWorldDigest(second.input);
    expect(builtA.issues).toEqual([]);
    expect(builtA.digest.fingerprint).toBe(builtB.digest.fingerprint);
    expect(builtA.digest.camera.length).toBeGreaterThan(0);
    expect(builtA.digest.operation.task).toBe("portrait");
    expect(first.input.read.token).toBe(
      standaloneCharacterReadToken({ characterId: SUBJECT, revision: REVISION }),
    );
    // An extra owner moving mints a different token — the retry-staleness half.
    const moved = assembleCharacterWorldDigest({
      digest,
      sources: joinedSources(),
      operation: characterPortraitImageOperation(),
      read: {
        kind: "standalone_character",
        characters: [{ characterId: SUBJECT, revision: REVISION }],
        extraRevisions: [{ owner: "item.library", entityId: "itm_1", revision: "r2" }],
      },
    });
    expect(moved.input.read.token).not.toBe(first.input.read.token);
  });

  /**
   * Fail-closed flows THROUGH, not merely out: an unjoined subject's missing
   * mandatory keys and suppression records must survive into the built world
   * digest (and the flat aggregate), and a committed-cut read must carry the
   * caller's cut token verbatim — the assembly never mints one for a chat
   * render, because the cut id IS the staleness check. Kills an assembly that
   * re-projects the slices but drops the loss records on the way in, which
   * would let a `refuseOnMissingRequired` lane render a subject with no
   * wardrobe-coverage authority.
   */
  it("forwards the adapter's fail-closed records and the committed cut token verbatim", () => {
    const digest = visualDigest();
    const assembly = assembleCharacterWorldDigest({
      digest,
      sources: {},
      operation: characterPortraitImageOperation(),
      read: { kind: "committed_cut", token: digest.cutId },
    });
    const exposureKey = `subject.${SUBJECT}.exposure`;
    const ageKey = `subject.${SUBJECT}.apparent_age`;
    expect(assembly.missingRequired).toContain(exposureKey);
    expect(assembly.missingRequired).toContain(ageKey);

    const built = buildImageWorldDigest(assembly.input).digest;
    expect(built.read).toMatchObject({ kind: "committed_cut", token: digest.cutId, atMinutes: digest.atMinutes });
    expect(built.subjects[0]?.missingRequired).toContain(exposureKey);
    expect(built.suppressions.some((entry) => entry.key === exposureKey)).toBe(true);
  });

  it("relaxes stable-sheet completeness only for a planned required subject-bound identity reference", () => {
    const sources = joinedSources();
    const source = sources[SUBJECT];
    if (source === undefined) throw new Error("fixture subject source is missing");
    const withoutHair: Readonly<Record<string, CharacterSubjectSources>> = {
      ...sources,
      [SUBJECT]: {
        ...source,
        attributes: (source.attributes ?? []).filter(
          (value) => value.id !== "hair.color" && value.id !== "identity.apparent_age",
        ),
      },
    };
    const reference = {
      role: "identity" as const,
      required: true,
      subjectRef: `subject.${SUBJECT}`,
      source: { owner: "test.fixture", key: "identity", entityId: SUBJECT },
    };
    const assembly = assembleCharacterWorldDigest({
      digest: visualDigest(),
      sources: withoutHair,
      operation: characterVariantImageOperation(),
      read: { kind: "committed_cut", token: "cut_fixture" },
      references: [reference],
    });
    const subject = assembly.input.subjects?.[0];
    expect(assembly.missingRequired).not.toContain(`subject.${SUBJECT}.appearance.hair.color`);
    expect(assembly.missingRequired).not.toContain(`subject.${SUBJECT}.apparent_age`);
    expect(subject?.facts.some((fact) => fact.concept === "subject.identity")).toBe(true);
    // The registry words eye colour as prose (#547); the label form is gone.
    expect(subject?.facts.find((fact) => fact.source.key === "eyes.color")?.value).toEqual({
      text: "blue eyes",
      phrase: { group: "eyes", role: "adjective", fragment: "blue", order: 1 },
    });
  });

  it("lets an intimate route replace the ordinary bust silhouette instead of stating it twice", () => {
    const sources = joinedSources();
    const source = sources[SUBJECT];
    if (source === undefined) throw new Error("fixture subject source is missing");
    const reveal: ImageWorldFact = {
      key: `subject.${SUBJECT}.reveal.breasts.size`,
      concept: "subject.intimate_anatomy",
      value: "breast size: medium",
      subjectRef: `subject.${SUBJECT}`,
      locus: "breasts",
      semanticTags: ["reveal:shape"],
      disposition: "optional_visual",
      priority: 5_000,
      source: { owner: "images.subject_reveal", key: "breasts.size", entityId: SUBJECT },
    };
    const assembly = assembleCharacterWorldDigest({
      digest: visualDigest(),
      sources: {
        ...sources,
        [SUBJECT]: {
          ...source,
          attributes: [
            ...(source.attributes ?? []),
            { id: "breasts.size", value: "medium", source: "creation" },
          ],
          realizedBody: realizeBody({ intimateRegions: ["breasts"] }),
        },
      },
      operation: characterSceneImageOperation({ subjectCount: 1 }),
      read: { kind: "committed_cut", token: "cut_fixture" },
      subjectFacts: { [SUBJECT]: [reveal] },
    });
    expect(assembly.input.subjects?.[0]?.facts.filter((fact) => fact.source.key === "breasts.size")).toEqual([
      reveal,
    ]);
  });

  // Filtering owns the final camera, after context, lane overrides and silence
  // resolve. Both the ordinary silhouette and route reveal must obey it.
  const cameraCases: readonly {
    name: string;
    context: "toward" | "away";
    lane?: CharacterCameraAssemblyInput;
    visible: boolean;
  }[] = [
    { name: "a rear context without lane facts", context: "away", visible: false },
    { name: "a front context without lane facts", context: "toward", visible: true },
    {
      name: "a rear lane overriding front context",
      context: "toward",
      lane: { facts: [{ component: "angle", band: "away", source: { owner: "test.camera", key: "angle" } }] },
      visible: false,
    },
    {
      name: "a front lane overriding rear context",
      context: "away",
      lane: { facts: [{ component: "angle", band: "toward", source: { owner: "test.camera", key: "angle" } }] },
      visible: true,
    },
    { name: "a silenced rear context", context: "away", lane: { silent: ["angle"] }, visible: true },
  ];
  it.each(cameraCases.flatMap((entry) => [false, true].map((reveal) => ({ ...entry, reveal }))))(
    "uses the resolved camera for $name, reveal=$reveal",
    ({ context, lane, visible, reveal }) => {
      const source = joinedSources()[SUBJECT];
      if (source === undefined) throw new Error("fixture subject source is missing");
      const routeFact = (key: string, concept: ImageWorldFact["concept"]): ImageWorldFact => ({
        key: `subject.${SUBJECT}.route.${concept}.${key}`,
        concept,
        value: "authored descriptor",
        subjectRef: `subject.${SUBJECT}`,
        semanticTags: [],
        disposition: "optional_visual",
        priority: 1,
        source: { owner: "test.route", key, entityId: SUBJECT },
      });
      const wardrobe = routeFact("outfit", "subject.wardrobe");
      const accessory = { ...routeFact("accessory", "subject.wardrobe"), value: "silver earrings" };
      const digest = visualDigest();
      const assembly = assembleCharacterWorldDigest({
        digest: {
          ...digest,
          cameraFacts: [{ component: "angle", band: context, segmentKind: "framing" }],
        },
        sources: {
          [SUBJECT]: {
            ...source,
            attributes: [...(source.attributes ?? []), { id: "breasts.size", value: "medium", source: "creation" }],
            realizedBody: realizeBody({ intimateRegions: ["breasts"] }),
          },
        },
        operation: characterVariantImageOperation(),
        read: { kind: "committed_cut", token: "cut_fixture" },
        ...(lane === undefined ? {} : { camera: lane }),
        subjectFacts: {
          [SUBJECT]: [wardrobe, accessory, ...(reveal ? [routeFact("breasts.size", "subject.intimate_anatomy")] : [])],
        },
      });
      const facts = assembly.input.subjects?.[0]?.facts ?? [];
      const anatomy = facts.filter((fact) => fact.source.key === "breasts.size");
      expect(anatomy).toHaveLength(visible ? 1 : 0);
      if (visible) expect(anatomy[0]?.concept).toBe(reveal ? "subject.intimate_anatomy" : "subject.appearance");
      expect(facts).toContainEqual(wardrobe);
      expect(facts).toContainEqual(accessory);
      expect(facts.some((fact) => fact.source.key === "hair.color")).toBe(true);
      const hiddenAnatomy = assembly.input.suppressions?.filter(
        (entry) => entry.reason === IMAGE_SUBJECT_ANATOMY_OUT_OF_VIEW,
      ) ?? [];
      expect(hiddenAnatomy).toHaveLength(visible ? 0 : 1);
      if (!visible) expect(hiddenAnatomy[0]?.key).toContain("breasts.size");
    },
  );
});

describe("characterChangeContract", () => {
  /**
   * The instruction-edit ruling made checkable: the preserve set is the
   * REQUIRED anchors the change does not touch — facts of the changed concept
   * and the replacement keys excluded, optional detail excluded. Kills
   * "preserve everything", the wording the research blames for the
   * squashed-figure geometry failure, and a derivation that pins the outfit
   * being replaced.
   *
   * The hair-concealment fact is here because it is the one required fact that
   * is NOT a fact of the source (PR #545 review). The projection states it
   * because the wardrobe this render draws hides the hair, and the reference is
   * ordinarily a bare-headed anchor — so "keep the hair concealment unchanged
   * from the source" asks for a concealment the photograph does not have, and
   * on the endpoint that reads its prompt as an edit instruction it compiled
   * "Keep … the hair concealment … unchanged from the source." beside the very
   * sentence saying no hair is visible (issue #312). Its own claim is the
   * instruction; the preserve set must not restate it.
   */
  it("derives the preserve set from the untouched required anchors", () => {
    const fact = (
      key: string,
      concept: ImageWorldFact["concept"],
      disposition: ImageWorldFact["disposition"],
    ): ImageWorldFact => ({
      key,
      concept,
      value: "stated",
      semanticTags: [],
      disposition,
      priority: 1,
      source: { owner: "test.fixture", key },
    });
    const subjects: ImageSubjectDigest[] = [
      {
        kind: "subject",
        ref: "subject.s1",
        entityId: "s1",
        label: "Mira",
        facts: [
          fact("s1/identity", "subject.identity", "required_visual"),
          fact("s1/morphology", "subject.morphology", "required_visual"),
          fact("s1/wardrobe", "subject.wardrobe", "required_visual"),
          fact("s1/hair_concealment", "subject.hair_concealment", "required_visual"),
          fact("s1/detail", "subject.appearance", "optional_visual"),
        ],
        morphology: [],
        missingRequired: [],
      },
    ];
    const change = characterChangeContract(
      {
        concept: "subject.wardrobe",
        value: "a floor-length wine-red silk kimono",
        replacements: [fact("s1/outfit-change", "subject.wardrobe", "required_visual")],
      },
      subjects,
    );
    expect(change.preserve).toEqual(["s1/identity", "s1/morphology"]);
    // Named apart from the equality above, so a regression reads as what it is
    // rather than as an array that grew by one.
    expect(change.preserve).not.toContain("s1/hair_concealment");
    expect(change.geometry).toBe("locked");
  });
});
