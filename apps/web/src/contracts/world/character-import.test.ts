import { describe, expect, it } from "vitest";
import {
  applyWorldCharacterImportSchema,
  applyWorldCharacterProfileFields,
  diffWorldCharacterProfile,
  worldCharacterAuthoredFields,
  type WorldCharacterImportShape,
} from "./character-import";
import { characterProfileObjectSchema, emptyCharacterProfile, type VoiceAnchors } from "./profile";

const sample = { name: "Iris", tags: ["scribe"], profile: emptyCharacterProfile() };

describe("World character import field policy", () => {
  it("presents every profile field separately from the Library card metadata", () => {
    const fields = worldCharacterAuthoredFields(sample).map(({ field }) => field);
    const profileIds = Object.keys(characterProfileObjectSchema.shape).map((field) => field === "tags" ? "profile.tags" : field);
    expect(fields).toEqual(expect.arrayContaining(["name", "tags", ...profileIds]));
    expect(new Set(fields).size).toBe(profileIds.length + 2);
  });

  it("copies selected authored fields and leaves other content independent", () => {
    const incoming = {
      name: "Iris Gold",
      tags: ["cartographer"],
      profile: {
        ...sample.profile,
        bio: "Left the archive.",
        voice: "Clipped and direct.",
        tags: ["patient"],
        voiceAnchors: { neverSays: [], cadence: "", petPhrases: [] },
      },
    };
    expect(diffWorldCharacterProfile(sample, incoming)).toEqual([
      { field: "name", label: "Name", current: "Iris", incoming: "Iris Gold" },
      { field: "tags", label: "Library tags", current: ["scribe"], incoming: ["cartographer"] },
      { field: "bio", label: "Biography", current: "", incoming: "Left the archive." },
      { field: "voice", label: "Voice", current: undefined, incoming: "Clipped and direct." },
      { field: "profile.tags", label: "Disposition tags", current: [], incoming: ["patient"] },
    ]);
    const world = applyWorldCharacterProfileFields(sample, incoming, ["voice", "profile.tags"]);
    expect(world).toEqual({
      ...sample,
      profile: { ...sample.profile, voice: "Clipped and direct.", tags: ["patient"] },
    });
    expect(world.profile.tags).not.toBe(incoming.profile.tags);
    expect(world.profile.playerRelationship).not.toBe(sample.profile.playerRelationship);
  });

  it("rejects unrecognized fields, repeated fields and empty selections", () => {
    const preview = { actorId: "iris-in-world", previewToken: "preview-digest", requestId: "one-confirmation" };
    for (const fields of [[], ["voice", "voice"], ["memories"], ["__proto__"]]) {
      expect(applyWorldCharacterImportSchema.safeParse({ ...preview, fields }).success).toBe(false);
    }
    expect(applyWorldCharacterImportSchema.safeParse({ ...preview, fields: ["voice"] }).success).toBe(true);
  });

  it("requires a review rule when an optional nested field is added", () => {
    const known = { petPhrases: true, cadence: true, neverSays: true } as const satisfies WorldCharacterImportShape<VoiceAnchors>;
    // @ts-expect-error Adding a nested optional field requires an explicit import rule.
    const missing: WorldCharacterImportShape<{ voiceAnchors: (VoiceAnchors & { pitch?: string })[] }> = { voiceAnchors: known };
    expect(missing.voiceAnchors).toBe(known);
    const repaired = { voiceAnchors: { ...known, pitch: true } } as const satisfies
      WorldCharacterImportShape<{ voiceAnchors: (VoiceAnchors & { pitch?: string })[] }>;
    expect(repaired.voiceAnchors.pitch).toBe(true);
  });
});
