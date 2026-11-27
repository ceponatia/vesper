import { imageAngleBands, type ImageWorldFact } from "@vesper/image-system/authoring";
import { describe, expect, it } from "vitest";
import { attributeRegistry, type AttributeValue } from "../attributes";
import type { RegionExposure } from "../items/visibility";
import { realizeBody } from "../species";
import {
  IMAGE_SUBJECT_INTIMATE_ANATOMY_CONCEPT,
  IMAGE_SUBJECT_REVEAL_OWNER,
  subjectIntimateRevealFacts,
  subjectAnatomyVisibleFromCamera,
  INTIMATE_CATEGORY_EXPOSURE,
} from "./subject-reveal";

/**
 * The typed intimate reveal — what a permitting scene rung states beside the
 * cut, and the coverage rule that decides it. Both, because `revealSurfaces`
 * has one caller: the projection below. This file owns what the projection adds
 * (which attributes become facts at all, and the fact each becomes) AND the
 * region-by-region matrix — shape through clothing, skin when its own region is
 * bare, untagged anatomy when its own region is exposed, sensory never.
 *
 * Falsified against a projection that read every attribute (hair colour would
 * become an "intimate" fact), against one that skipped applicability (a body
 * with no breasts would state nipples), against one that gated every tier on
 * exposure alike (a dressed subject would state no silhouette at all), and
 * against one that read a single coverage answer for the whole body (a bare
 * pelvis would uncover the torso's skin).
 *
 * The WORDING is the registry's either way (#547): a reveal fact REPLACES the
 * cut's own appearance fact for the same attribute on a permitting route
 * (`character-digest.ts`), so the two paths have to word one attribute one way
 * — the phrase record where the registry declares a phrase, its `Label: value`
 * form lower-cased into a clause where it does not. A reveal that still said
 * "breast size: full" would make the uncensored rung read as the registry
 * listing the moderated one had already stopped being.
 */

/**
 * `breasts.size` as the registry words it: a phrase in the `build` group whose
 * standalone form is the fragment itself, because a `with` phrase is already a
 * whole noun phrase.
 */
const FULL_BUST = { text: "a full bust", phrase: { group: "build", role: "with", fragment: "a full bust" } };

const base = (id: AttributeValue["id"], value: AttributeValue["value"]): AttributeValue => ({
  id,
  value,
  source: "base",
});
const COVERED = { torso: "covered", pelvis: "covered", legs: "covered", feet: "covered" } as const;

describe("subjectIntimateRevealFacts", () => {
  const attributes = [
    base("hair.color", "auburn"), // not intimate at all
    base("breasts.size", "full"), // shape — reads through clothing
    base("breasts.nipples", "large"), // skin — needs the torso bare
    base("vulva.labia_minora", "protruding"), // untagged — needs the pelvis exposed
    base("vulva.scent", "musky"), // sensory — never renders, however bare the body
  ];

  it("projects only the intimate attributes this coverage state lets a route show, as typed subject facts", () => {
    const facts = subjectIntimateRevealFacts({
      subjectId: "chr-1",
      attributes,
      exposure: { ...COVERED, torso: "bare" },
      realizedBody: realizeBody({ intimateRegions: ["breasts", "vulva"] }),
    });
    // One phrased attribute and one unphrased one, side by side: the nipple
    // vocabulary declares no prose form, so its label stands and both shapes
    // travel in the same projection.
    expect(facts.map((fact) => fact.value)).toEqual([FULL_BUST, "nipples: large"]);
    for (const fact of facts) {
      expect(fact.concept).toBe(IMAGE_SUBJECT_INTIMATE_ANATOMY_CONCEPT);
      expect(fact.subjectRef).toBe("subject.chr-1");
      expect(fact.disposition).toBe("optional_visual");
      expect(fact.source).toEqual({ owner: IMAGE_SUBJECT_REVEAL_OWNER, key: expect.any(String), entityId: "chr-1" });
    }
    expect(new Set(facts.map((fact) => fact.key)).size).toBe(facts.length);
  });

  it("gates each region on its OWN coverage, and states silhouette through clothing", () => {
    const reveal = (exposure: RegionExposure) =>
      subjectIntimateRevealFacts({
        subjectId: "chr-1",
        attributes,
        exposure,
        realizedBody: realizeBody({ intimateRegions: ["breasts", "vulva"] }),
      }).map((fact) => fact.value);
    // Dressed: the silhouette is all a covered body lets the prompt say.
    expect(reveal(COVERED)).toEqual([FULL_BUST]);
    // Bare below the waist only: the pelvis earns its untagged anatomy while the
    // still-covered torso keeps its surface detail withheld.
    expect(reveal({ ...COVERED, pelvis: "bare" })).toEqual([FULL_BUST, "labia minora: protruding"]);
  });

  it("states nothing for anatomy the realized body does not have", () => {
    const facts = subjectIntimateRevealFacts({
      subjectId: "chr-1",
      attributes,
      exposure: { ...COVERED, torso: "bare", pelvis: "bare" },
      realizedBody: realizeBody({ intimateRegions: [] }),
    });
    expect(facts).toEqual([]);
  });
});


describe("subjectAnatomyVisibleFromCamera", () => {
  const fact = (key: string, concept: ImageWorldFact["concept"]): ImageWorldFact => ({
    key,
    concept,
    value: "authored descriptor",
    semanticTags: [],
    disposition: "optional_visual",
    priority: 1,
    source: { owner: IMAGE_SUBJECT_REVEAL_OWNER, key },
  });

  // Every front-anatomy registry attribute on both paths, not only nipples.
  const definitions = attributeRegistry.definitions.filter((def) => INTIMATE_CATEGORY_EXPOSURE[def.category] !== undefined);
  it.each(imageAngleBands)("gates ordinary and intimate front anatomy for angle %s", (band) => {
    expect(definitions.length).toBeGreaterThan(0);
    for (const def of definitions) {
      for (const concept of ["subject.appearance", "subject.intimate_anatomy"] as const) {
        expect(subjectAnatomyVisibleFromCamera(fact(def.id, concept), [
          { component: "angle", band, source: { owner: "test.camera", key: "angle" } },
        ]), `${band}: ${concept}: ${def.id}`).toBe(band !== "away");
      }
    }
  });

  it("preserves wardrobe and identity facts even when their source key names front anatomy", () => {
    const camera = [{ component: "angle", band: "away", source: { owner: "test.camera", key: "angle" } }] as const;
    for (const concept of ["subject.wardrobe", "subject.identity"] as const) {
      expect(subjectAnatomyVisibleFromCamera(fact("breasts.size", concept), camera)).toBe(true);
    }
    expect(subjectAnatomyVisibleFromCamera(fact("hair.color", "subject.appearance"), camera)).toBe(true);
    expect(subjectAnatomyVisibleFromCamera(fact("unregistered", "subject.appearance"), camera)).toBe(true);
    expect(subjectAnatomyVisibleFromCamera(fact("breasts.size", "subject.appearance"), [])).toBe(true);
  });
});
