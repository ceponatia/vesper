import { describe, expect, it } from "vitest";
import {
  characterProfileSchema,
  CHARACTER_SCHEDULE_MAX_ROWS,
  describeScheduleWindow,
  emptyCharacterProfile,
  emptyVoiceAnchors,
  formatScheduleMinute,
  formatScheduleRhythm,
  hasVoiceAnchors,
  SCHEDULE_DAY_PARTS,
  scheduleDayPartById,
  scheduleEntrySchema,
  scheduleKinds,
  toPublicCharacterProfile,
  VOICE_PET_PHRASES_MAX,
  voiceAnchorsSchema,
  type ScheduleEntry,
} from "./profile";

const entry = (over: Partial<ScheduleEntry> = {}): ScheduleEntry => ({
  startMinute: 360,
  endMinute: 720,
  locationName: "the Dockside Café",
  activity: "waiting tables",
  ...over,
});

describe("schedule day parts", () => {
  it("looks up only named day parts", () => {
    for (const part of SCHEDULE_DAY_PARTS) {
      expect(scheduleDayPartById(part.id)).toBe(part);
    }
    expect(scheduleDayPartById("brunch")).toBeUndefined();
  });

  it("formats minutes as a 12-hour clock face", () => {
    expect(formatScheduleMinute(0)).toBe("12am");
    expect(formatScheduleMinute(360)).toBe("6am");
    expect(formatScheduleMinute(750)).toBe("12:30pm");
    expect(formatScheduleMinute(1439)).toBe("11:59pm");
  });

  it("keeps exact times and weekdays, even for preset and overnight windows", () => {
    expect(describeScheduleWindow(entry())).toBe("6am–12pm");
    expect(describeScheduleWindow(entry({ startMinute: 570, endMinute: 840 }))).toBe("9:30am–2pm");
    expect(describeScheduleWindow(entry({ days: [1, 3, 5] }))).toBe("6am–12pm (Mon/Wed/Fri)");
    expect(describeScheduleWindow(entry({ startMinute: 1380, endMinute: 360, days: [5] }))).toBe("11pm–6am next day (Fri)");
  });

  it("renders the compact rhythm line the initiative cue consumes", () => {
    const rhythm = formatScheduleRhythm([
      entry(),
      entry({ startMinute: 1080, endMinute: 1380, activity: "sketching", locationName: "the pier" }),
    ]);
    expect(rhythm).toBe("6am–12pm: waiting tables at the Dockside Café; 6pm–11pm: sketching at the pier");
    expect(formatScheduleRhythm([])).toBe("");
  });
});

describe("voiceAnchors", () => {
  it("trims, drops blanks, and caps the lists", () => {
    const parsed = voiceAnchorsSchema.parse({
      petPhrases: ["  no promises  ", "", "  ", ...Array.from({ length: 10 }, (_, i) => `p${i}`)],
      cadence: "  clipped and dry  ",
      neverSays: ["babe", ""],
    });
    expect(parsed.petPhrases).toContain("no promises");
    expect(parsed.petPhrases.length).toBeLessThanOrEqual(VOICE_PET_PHRASES_MAX);
    expect(parsed.petPhrases).not.toContain("");
    expect(parsed.cadence).toBe("clipped and dry");
    expect(parsed.neverSays).toEqual(["babe"]);
  });

  it("degrades a malformed value to empty anchors rather than throwing", () => {
    expect(voiceAnchorsSchema.parse("not an object")).toEqual(emptyVoiceAnchors());
    expect(voiceAnchorsSchema.parse(undefined)).toEqual(emptyVoiceAnchors());
    expect(voiceAnchorsSchema.parse({ petPhrases: "oops", cadence: 5, neverSays: null })).toEqual(emptyVoiceAnchors());
  });

  it("old rows parse unchanged: no voiceAnchors key ⇒ empty ⇒ hasVoiceAnchors false", () => {
    const profile = characterProfileSchema.parse({ bio: "x" });
    expect(profile.voiceAnchors).toEqual(emptyVoiceAnchors());
    expect(hasVoiceAnchors(profile.voiceAnchors)).toBe(false);
  });

  it("hasVoiceAnchors is true when any field carries content", () => {
    expect(hasVoiceAnchors({ petPhrases: ["hey"], cadence: "", neverSays: [] })).toBe(true);
    expect(hasVoiceAnchors({ petPhrases: [], cadence: "clipped", neverSays: [] })).toBe(true);
    expect(hasVoiceAnchors(emptyVoiceAnchors())).toBe(false);
  });
});

describe("profile.schedule boundary (element-wise catch)", () => {
  it("drops a bad row alone instead of failing the profile parse", () => {
    const parsed = characterProfileSchema.parse({
      schedule: [
        { startMinute: 360, endMinute: 720, locationName: "the quay", activity: "inspection" },
        { startMinute: 360, endMinute: 720, locationName: "", activity: "" }, // a blank editor row
        "not even an object",
      ],
    });
    expect(parsed.schedule).toEqual([
      { startMinute: 360, endMinute: 720, locationName: "the quay", activity: "inspection" },
    ]);
  });

  it("normalizes exact duplicates but preserves distinct overlaps and readable oversized authored schedules", () => {
    const first = entry({ kind: "wash" });
    const distinct = entry({ kind: "wash", activity: "different activity" });
    const oversized = Array.from({ length: CHARACTER_SCHEDULE_MAX_ROWS + 1 }, (_, index) =>
      entry({ startMinute: index, endMinute: index + 1, activity: `row ${index}` }),
    );
    expect(characterProfileSchema.parse({ schedule: [first, first, distinct] }).schedule).toEqual([first, distinct]);
    expect(characterProfileSchema.parse({ schedule: oversized }).schedule).toEqual(oversized);
  });
});

describe("scheduleEntrySchema kind (#320, owner ruling 2026-09-27)", () => {
  it("exports exactly the five ruled kinds — no commute or errand", () => {
    expect(scheduleKinds).toEqual(["sleep", "wash", "meal", "work", "leisure"]);
  });

  it("a legacy row with no kind key stays valid and reads as no kind", () => {
    const parsed = characterProfileSchema.parse({ schedule: [entry()] });
    expect(parsed.schedule).toEqual([entry()]);
    expect(parsed.schedule[0]?.kind).toBeUndefined();
  });

  it("round-trips every ruled kind through the profile schema", () => {
    for (const kind of scheduleKinds) {
      const parsed = scheduleEntrySchema.parse(entry({ kind }));
      expect(parsed.kind).toBe(kind);
    }
  });

  it("an unrecognized stored kind degrades to no kind with the rest of the row intact, never dropping it", () => {
    const parsed = characterProfileSchema.parse({
      schedule: [{ ...entry(), kind: "commute" }],
    });
    expect(parsed.schedule).toEqual([entry()]);
    expect(parsed.schedule[0]?.kind).toBeUndefined();
  });

  it("\"unknown\" itself is not a selectable kind", () => {
    expect((scheduleKinds as readonly string[]).includes("unknown")).toBe(false);
    const parsed = scheduleEntrySchema.parse({ ...entry(), kind: "unknown" });
    expect(parsed.kind).toBeUndefined();
  });
});

describe("character activity preference", () => {
  it("accepts an authored preference and distinguishes clearing from omission", () => {
    const intimatePreference = { interest: "foot-fetish", disposition: "curious", privateOnly: true };
    expect(characterProfileSchema.parse({ intimatePreference }).intimatePreference).toEqual(intimatePreference);
    expect(characterProfileSchema.parse({ intimatePreference: null }).intimatePreference).toBeNull();
    expect(emptyCharacterProfile()).not.toHaveProperty("intimatePreference");
    expect(characterProfileSchema.safeParse({ intimatePreference: { interest: "unknown" } }).success).toBe(false);
  });
});

describe("toPublicCharacterProfile", () => {
  /** A profile with something authored in EVERY section, so an exclusion is a real one. */
  const authored = characterProfileSchema.parse({
    bio: "Runs the glassworks on the quay.",
    personality: "Dry, watchful, slow to warm.",
    voice: "low, unhurried, a little amused",
    intimacy: "takes her time; hates being rushed",
    intimatePreference: { interest: "foot-fetish", privateOnly: true },
    microExemplars: [{ situation: "pushed about her past", line: "That's a long story and you're not that patient." }],
    voiceAnchors: { petPhrases: ["no promises"], cadence: "clipped and dry", neverSays: ["babe"] },
    age: "34",
    speciesId: "elf",
    heritageId: "dark_elf",
    bodyPlanId: "humanoid",
    intimateRegions: ["vulva", "breasts"],
    bodyFeatures: ["wings"],
    attributes: [
      { id: "identity.gender", value: "female", source: "manual", note: "author's note" },
      { id: "hair.color", value: "black", source: "creation" },
      { id: "identity.apparent_age", value: "thirties", source: "creation" },
    ],
    tags: ["aloof"],
    preferences: [{ target: "compliment", valence: "dislike" }],
    socialCards: [],
    drives: [{ want: "to reopen the gallery", why: "it was her mother's", secrecy: "secret" }],
    traits: [{ id: "warmth", value: 30, source: "creation" }],
    playerRelationship: { familiarity: "acquainted", regard: "warm", kind: "neighbour", history: "a bad winter", note: "You owe her money." },
    aliases: ["the glassblower"],
    outfits: [{ id: "everyday", name: "Everyday", items: ["item-1"] }],
    schedule: [{ startMinute: 360, endMinute: 720, locationName: "the quay", activity: "inspection" }],
  });

  it("is exactly the allow-listed presentation keys", () => {
    expect(Object.keys(toPublicCharacterProfile(authored)).sort()).toEqual([
      "age",
      "attributes",
      "bio",
      "personality",
      "speciesId",
    ]);
  });

  it("carries the presentation values the public preview renders", () => {
    const projected = toPublicCharacterProfile(authored);
    expect(projected.bio).toBe("Runs the glassworks on the quay.");
    expect(projected.personality).toBe("Dry, watchful, slow to warm.");
    expect(projected.age).toBe("34");
    expect(projected.speciesId).toBe("elf");
  });

  it("withholds narrator guidance, authored secrets and hidden stance", () => {
    const projected: Record<string, unknown> = { ...toPublicCharacterProfile(authored) };
    for (const key of [
      "voice",
      "intimacy",
      "intimatePreference",
      "microExemplars",
      "voiceAnchors",
      "drives",
      "traits",
      "preferences",
      "socialCards",
      "playerRelationship",
      "tags",
      "aliases",
      "outfits",
      "schedule",
      "heritageId",
      "bodyPlanId",
      "intimateRegions",
      "bodyFeatures",
    ]) {
      expect(projected[key]).toBeUndefined();
    }
    // The source profile really did carry them — the exclusions are doing work.
    expect(authored.drives[0]?.secrecy).toBe("secret");
    expect(authored.intimatePreference?.privateOnly).toBe(true);
    expect(authored.voiceAnchors.petPhrases).toEqual(["no promises"]);
    expect(authored.playerRelationship.note).toBe("You owe her money.");
  });

  it("projects the attributes section rather than passing it whole", () => {
    const projected = toPublicCharacterProfile(authored);
    // Only the already-public browse facet survives, reduced to {id, value}.
    expect(projected.attributes).toEqual([{ id: "identity.gender", value: "female" }]);
    expect(Object.keys(projected.attributes[0] ?? {}).sort()).toEqual(["id", "value"]);
    expect(authored.attributes).toHaveLength(3);
  });

  it("an empty profile projects to empty presentation, never undefined", () => {
    expect(toPublicCharacterProfile(emptyCharacterProfile())).toEqual({
      bio: "",
      personality: "",
      age: "",
      speciesId: "human",
      attributes: [],
    });
  });
});
