import { createHash } from "node:crypto";
import { findSceneStagingSurfaceDigestMismatches } from "@vesper/image-system/authoring";
import { describe, expect, it } from "vitest";
import { FULLY_COVERED } from "../items/visibility";
import {
  sceneCameraHeightById,
  sceneShotDistanceById,
  sceneSubjectOrientationById,
} from "./scene-camera";
import {
  sceneStagingById,
  sceneStagingContactEvidence,
  sceneStagingIds,
  sceneStagingList,
  sceneStagingOrder,
  sceneStagingSurfaceFormTable,
  sceneStagings,
  stagingEvidenceFromContacts,
  type SceneContactPairRead,
  type SceneStagingId,
} from "./scene-staging";
import { viewerBodyPartById } from "./viewer-body";

/**
 * The bare-limb patterns, copied VERBATIM from `server/images/prompts-scene-plan.ts` (the
 * phantom-limb backstop `bindLimbsToOwner` runs). A contracts test may not import server
 * code, and the copy is deliberate: these templates are the one place explicit limb
 * geometry is written by hand, so they get checked against the exact pattern the runtime
 * scrub uses.
 */
const BARE_LIMB = /\b(?:a|an|one)\s+(hand|arm|leg|foot|finger|thumb|palm|wrist|knee|elbow)\b(?!['’-])/gi;
const BOTH_LIMBS = /\bboth\s+(hands|arms|legs|feet|knees|elbows)\b/gi;

/** `.test` on a `/g` pattern carries `lastIndex` between calls; check against a fresh copy each time. */
const matches = (pattern: RegExp, text: string): boolean => new RegExp(pattern.source, "i").test(text);

const GENDERED_PRONOUN = /\b(she|he|her|hers|his|him)\b/i;
const NEGATION = /\b(no|not|never|without|nor)\b/i;

/** Every limb noun in a template has to belong to somebody — the subject, or the viewer. */
const LIMB_NOUN = /\b(hands?|arms?|legs?|foot|feet|fingers?|thumbs?|palms?|wrists?|knees?|elbows?)\b/gi;

const bind = (template: string): string => template.replaceAll("{name}", "Mira");

/** The exposure regions a staging may demand — the whole of `RegionExposure`. */
const EXPOSURE_KEYS = Object.keys(FULLY_COVERED);

describe("the staging registry", () => {
  // The record itself is total by type — it satisfies the shared table, so a missing or
  // invented arrangement does not compile. What no compiler checks is the ORDER list the
  // composer's menu is walked in: an arrangement absent from it is simply never offered,
  // which looks exactly like a model declining to use it.
  it("orders every arrangement exactly once, and the list view follows that order", () => {
    expect([...sceneStagingOrder].sort()).toEqual([...sceneStagingIds].sort());
    expect(new Set(sceneStagingOrder).size).toBe(sceneStagingOrder.length);
    expect(sceneStagingList.map((entry) => entry.id)).toEqual([...sceneStagingOrder]);
  });

  it("resolves every id and nothing the composer invented", () => {
    for (const id of sceneStagingIds) expect(sceneStagingById(id)?.id).toBe(id);
    expect(sceneStagingById("carried_bridal")).toBeUndefined();
    expect(sceneStagingById("")).toBeUndefined();
  });

  it("every entry carries a selection hint, and no two are the same sentence", () => {
    for (const entry of sceneStagingList) {
      expect(entry.hint.trim().length, entry.id).toBeGreaterThan(0);
      // The hint is read by a planner choosing an id, not rendered into a prompt, so it
      // carries no `{name}` placeholder — a stray one would reach a model as literal braces.
      expect(entry.hint, entry.id).not.toContain("{name}");
    }
    const hints = sceneStagingList.map((entry) => entry.hint);
    expect(new Set(hints).size).toBe(hints.length);
  });

  it("gives sibling variants hints that name what separates them", () => {
    // The pairs that cost the 2026-08-15 A/B: each differs from its sibling by one detail,
    // and a hint that omitted that detail would leave the composer guessing between two
    // entries that describe the same act.
    const hint = (id: SceneStagingId): string => sceneStagingById(id)?.hint.toLowerCase() ?? "";

    // Hand on her head is the whole of the difference here.
    expect(hint("kneeling_before_viewer_guided")).toContain("head");
    expect(hint("kneeling_before_viewer")).not.toContain("on top of her head");

    // Bare-ness is the whole of the difference here.
    expect(hint("held_from_behind_bare")).toContain("bare");
    expect(hint("held_from_behind")).toContain("dressed");

    // Facing is the whole of the difference in these two pairs.
    expect(hint("astride_viewer_facing")).toContain("facing");
    expect(hint("astride_viewer_away")).toContain("away");
    expect(hint("pressed_to_wall_facing")).toContain("facing");
    expect(hint("pressed_to_wall_away")).toContain("back to the viewer");
  });

  it("every template is a non-empty {name} template", () => {
    for (const entry of sceneStagingList) {
      expect(entry.template.trim().length, entry.id).toBeGreaterThan(0);
      expect(entry.template, entry.id).toContain("{name}");
    }
  });

  // Registry data, so every id it names must be real: an unknown camera id would silently
  // leave the composer's own camera standing, and an unknown viewer part would be dropped
  // by resolveViewerParts with no trace of what the staging meant to show.
  it("names only cameras the camera registry knows", () => {
    for (const entry of sceneStagingList) {
      expect(sceneSubjectOrientationById(entry.camera.orientation), entry.id).toBeDefined();
      expect(sceneShotDistanceById(entry.camera.distance), entry.id).toBeDefined();
      expect(sceneCameraHeightById(entry.camera.height), entry.id).toBeDefined();
    }
  });

  it("names only viewer parts the viewer-body registry knows", () => {
    for (const entry of sceneStagingList) {
      for (const part of entry.viewerParts) expect(viewerBodyPartById(part), `${entry.id}/${part}`).toBeDefined();
    }
  });

  it("names only real exposure regions in requiresBare", () => {
    for (const entry of sceneStagingList) {
      for (const region of entry.requiresBare) expect(EXPOSURE_KEYS, entry.id).toContain(region);
    }
  });
});

describe("the template phrasing rules", () => {
  // THE phantom-limb pin. An unowned limb in a first-person prompt reads as the viewer's
  // own foreground limb — or, worse, as a third person standing in the room.
  it("leaves no unbound limb once {name} is substituted", () => {
    for (const entry of sceneStagingList) {
      expect(matches(BARE_LIMB, bind(entry.template)), entry.id).toBe(false);
      expect(matches(BOTH_LIMBS, bind(entry.template)), entry.id).toBe(false);
    }
  });

  // Stronger than the regex above: every limb noun must be immediately preceded by a
  // possessive naming its owner, so no phrasing the pattern happens not to cover can slip
  // a free-floating limb into a prompt.
  it("possessively binds every limb noun to the subject or to the viewer", () => {
    for (const entry of sceneStagingList) {
      const bound = bind(entry.template);
      for (const match of bound.matchAll(LIMB_NOUN)) {
        const before = bound.slice(0, match.index);
        expect(before, `${entry.id}: "${match[0]}"`).toMatch(/(Mira's|viewer's own|viewer's)\s*$/);
      }
    }
  });

  it("uses no gendered pronoun and no negation", () => {
    for (const entry of sceneStagingList) {
      expect(entry.template, entry.id).not.toMatch(GENDERED_PRONOUN);
      expect(entry.template, entry.id).not.toMatch(NEGATION);
    }
  });
});

describe("the gates each entry carries", () => {
  // The rule, stated as a test: a template that names an explicit act or intimate anatomy
  // is intimate, and rides only the uncensored route. A clothed-capable hold is not.
  it("marks exactly the explicit entries intimate", () => {
    const intimate = sceneStagingList.filter((entry) => entry.intimate).map((entry) => entry.id);
    expect(intimate).toEqual([
      "held_from_behind_bare",
      "kneeling_before_viewer",
      "kneeling_before_viewer_guided",
      "astride_viewer_facing",
      "astride_viewer_away",
      "bent_over_surface",
      "on_all_fours",
      "lying_beneath_viewer",
    ]);
  });

  // Clothed-capable holds must stay renderable on a fully dressed subject, or the whole
  // "held from behind" case never fires outside intimate play.
  it("leaves the clothed-capable holds free of exposure requirements", () => {
    for (const id of [
      "held_from_behind",
      "lying_face_down",
      "spooned_from_behind",
      "pressed_to_wall_facing",
      "pressed_to_wall_away",
    ]) {
      const entry = sceneStagingById(id);
      expect(entry?.intimate, id).toBe(false);
      expect(entry?.requiresBare, id).toEqual([]);
    }
  });

  it("requires a bare pelvis for every penetrative staging", () => {
    for (const entry of sceneStagingList) {
      if (!entry.template.includes("penetration") && !entry.template.includes("bare hips")) continue;
      expect(entry.requiresBare, entry.id).toContain("pelvis");
    }
  });

  // Owner ruling 2026-08-14. Every template describes a two-body geometry between the
  // subject and the viewer, so a second present NPC would make the sentence a lie about
  // who is where. The gate itself runs in resolveScenePlan.
  it("is solo-cast throughout in v1", () => {
    for (const entry of sceneStagingList) expect(entry.cast, entry.id).toBe("solo");
  });

  // Away means fully away (owner ruling 2026-08-10): a staging never claims the glance,
  // which is a separate physical claim needing its own narration evidence.
  it("never claims the glance back", () => {
    for (const entry of sceneStagingList) expect(entry.camera.orientation).not.toBe("away_glance_back");
  });
});

/**
 * The three configurations the owner pinned as the pass/fail acceptance scenes.
 * Their camera, viewer parts, and the
 * elements their templates have to be able to express are graded in the probe, so they are
 * pinned here rather than left to a later phrasing pass.
 */
describe("the acceptance-scene entries", () => {
  it("stages doggy style away from the camera with the viewer's hands on her waist or hips", () => {
    const entry = sceneStagingById("on_all_fours");
    expect(entry?.camera).toEqual({ orientation: "away", distance: "close", height: "high" });
    expect(entry?.viewerParts).toEqual(["hands", "forearms"]);
    expect(entry?.template).toContain("on all fours");
    expect(entry?.template).toContain("{name}'s back to the camera");
    expect(entry?.template).toContain("facing away from the lens");
    // The frame-edge clause is part of the pin, and it is pinned in its STRENGTHENED form
    // (probe runs 2026-08-14 and 2026-08-15b): hands stated without an entry edge were drawn
    // as HER hands and the viewer vanished, and a bare "lower edge" lost them the same way
    // under a stronger LoRA. Naming the forearm and the corners it enters from is what gives
    // the limb a viewer-side origin — weakening either half re-opens the failure.
    expect(entry?.template).toContain(
      "the viewer's own hands and forearms entering frame from the lower corners onto {name}'s waist and hips",
    );
    // Her arms are spent forward — the pose pin AND the reason no free pair of her hands is
    // available to be recruited onto her own hips.
    expect(entry?.template).toContain("{name}'s arms straight ahead and {name}'s palms planted");
  });

  it("stages oral both ways — her face up, or the crown of her head under the viewer's hand", () => {
    const facing = sceneStagingById("kneeling_before_viewer");
    expect(facing?.camera).toEqual({ orientation: "toward_viewer", distance: "close", height: "high" });
    expect(facing?.viewerParts).toEqual(["genitals"]);
    expect(facing?.template).toContain("{name}'s face tilted up toward the viewer");
    expect(facing?.template).toContain("{name}'s mouth on the viewer's own genitals");
    // The orientation says toward_viewer, so the face reads full unless the entry overrides it.
    expect(facing?.faceVisibility).toBeUndefined();

    const guided = sceneStagingById("kneeling_before_viewer_guided");
    expect(guided?.camera).toEqual({ orientation: "toward_viewer", distance: "close", height: "high" });
    expect(guided?.viewerParts).toEqual(["hands", "forearms", "genitals"]);
    expect(guided?.template).toContain("{name}'s head bowed");
    expect(guided?.template).toContain("the crown of {name}'s head toward the camera");
    // Kept deliberately as an assertion of contact. A contact verb ("lips wrapped tight
    // around") was probed and cost the anchor's win — the anatomy went absent 0/3 — so this
    // wording stands with a known residue: present 3/3, mouth actually on it 0/3.
    expect(guided?.template).toContain("{name}'s mouth on the viewer's own genitals");
    // The hand keeps its arm and its source edge (probe run 2026-08-15b): stated as a hand
    // on her head alone it came back a phantom arm behind her head, or hers, reaching up.
    expect(guided?.template).toContain("the viewer's own arm entering frame from the upper edge");
    expect(guided?.template).toContain("the viewer's own hand resting flat on top of {name}'s head");
    // Her hands are spoken for — cheaply, pinned where the model puts them unprompted, so the
    // characters go to the clause below instead. Two richer placements were tried and neither
    // was what fixed the act.
    expect(guided?.template).toContain("{name}'s palms on the floor");
    // The act's own frame anchor, mirroring the arm clause's edge idiom to the lower edge.
    // Contact alone ("mouth on the viewer's own genitals") left the anatomy unlocated, and
    // the staged-part rule suppresses the registry's generic near-the-lens line for it.
    expect(guided?.template).toContain(
      "the viewer's own genitals rising into frame from the lower edge",
    );
    // The whole reason the override field exists: the camera faces her, and the face is
    // hidden by head angle alone, so the lock adaptation's `hidden` branch fires off this.
    expect(guided?.faceVisibility).toBe("hidden");
  });

  it("stages missionary with penetration at the bottom edge and either hand position", () => {
    const entry = sceneStagingById("lying_beneath_viewer");
    expect(entry?.camera).toEqual({ orientation: "toward_viewer", distance: "close", height: "high" });
    expect(entry?.viewerParts).toEqual(["hands", "genitals"]);
    expect(entry?.template).toContain("{name}'s face turned up toward the camera");
    expect(entry?.template).toContain("the viewer's own genitals entering frame at the bottom edge");
    expect(entry?.template).toContain("penetration");
    // "legs OR waist" both pass the grading, so the template names both.
    expect(entry?.template).toContain("the viewer's own hands holding {name}'s legs and waist");
  });
});

/**
 * Committed contact standing in for a narration quote. The table is EMPTY today and the
 * comment on it says why: the chat lane commits affectionate touch only (a hand meeting
 * shoulders, arms, back, head, hair), and every one of those pairs is consistent with
 * several stagings and with none. These tests pin the empty-and-typed state and the
 * degradation it implies, so the first real row has to be added deliberately.
 */
describe("contact as staging evidence", () => {
  it("names only real staging ids", () => {
    for (const row of sceneStagingContactEvidence) expect(sceneStagingById(row.stagingId)).toBeDefined();
  });

  it("grounds nothing today, so every staging still has to earn a quote", () => {
    expect(sceneStagingContactEvidence).toEqual([]);
    const handOnHerBack: SceneContactPairRead = {
      sourceLocationId: "hands",
      targetLocationId: "back",
      sourceIsPlayer: true,
    };
    // The tempting row, and the reason it is not there: a hand on the back belongs to a
    // face-to-face embrace as readily as to a hold from behind.
    expect(stagingEvidenceFromContacts([handOnHerBack], "held_from_behind")).toBe(false);
    expect(stagingEvidenceFromContacts([handOnHerBack], "spooned_from_behind")).toBe(false);
    expect(stagingEvidenceFromContacts([], "on_all_fours")).toBe(false);
    expect(stagingEvidenceFromContacts([handOnHerBack], "not_a_staging")).toBe(false);
  });
});

/**
 * The one place in the application that runs SHA-256, and the defect it kills.
 *
 * The tuning comments in this registry are measurement records, not opinions: replacing
 * `kneeling_before_viewer_guided`'s contact verb took the viewer's anatomy from present in
 * three renders of three to absent in three of three, and `on_all_fours` lost the viewer's
 * hands twice before the frame-corner clause held them. Every one of those results is a fact
 * about a specific string, cited as `on_all_fours@1`.
 *
 * So a wording edit that leaves the revision alone is not a small thing: the name silently
 * comes to mean different bytes, and every measurement filed under it becomes a claim about a
 * sentence that no longer exists. The digest is what makes that loud — the hash is handed in
 * from here because `@vesper/image-system` is browser-portable and may not evaluate
 * `node:crypto`, and this is where the rule is executed rather than described: SHA-256 over
 * the UTF-8 bytes of the template, `{name}` intact, and nothing else.
 */
/**
 * The revision ledger: what each human revision has ALWAYS meant, in bytes.
 *
 * APPEND-ONLY. A row here is a historical claim, not a mirror of the current table — editing
 * one rewrites what a past measurement was measured against, which is the single thing this
 * file exists to prevent.
 *
 * The digest check alone cannot enforce a revision bump, because the digest lives beside the
 * text it hashes: changing the wording and the digest together leaves the recomputed hash
 * agreeing with the stored one, and `@1` silently comes to mean new bytes with CI green. This
 * ledger is the independent half. Its entry for `@1` was written when `@1` was, so a wording
 * edit that keeps the revision now contradicts a line the edit did not touch.
 *
 * The edit path for changing measured wording is therefore: change the template, recompute the
 * digest, bump the revision, and APPEND the new revision here. Three of those four are in one
 * file and this one is not, which is the point.
 */
const SURFACE_REVISION_LEDGER: Readonly<Record<string, string>> = {
  "held_from_behind@1": "e954404cfcce2cdeaa0737c50fb487d4a2c996b78307da51257b2818edc46ceb",
  "held_from_behind_bare@1": "6a868ee7d30b77e60aca6c5c0dafb5df132a5420e6c4dc8b33e0b7344ba76068",
  "kneeling_before_viewer@1": "dcb0c21e9826606b704745f856bffeec173c377b93ac5724e0eb36d1887f53ff",
  "kneeling_before_viewer_guided@1": "723e8a49e7356c5360db8182c624a35f6067530d44d575073ccf1c12176aec95",
  "astride_viewer_facing@1": "06a751ad09ad50233be551fa045163b6b9b773ca80ff5ec869a5f82815628899",
  "astride_viewer_away@1": "c236e982ec293a6965b6d9d79651833462013ea43f8875e9ffe67500cbe0b1b3",
  "bent_over_surface@1": "33feef7aeb628765cc1fdeb9085e46a128baf26c762ba6d390c8ed0170c6a762",
  "on_all_fours@1": "d3f2f60b7d66a587a6f270dbbec9c4167a058d703b1b1fe6a069f03cb2d167e4",
  "lying_beneath_viewer@1": "8144f5704ff8538e805fe46e7ded68bce88721bacdc097284adb799e079bebe8",
  "lying_face_down@1": "be6218c3fdb15f453825d9027c5162df4542d61edffbdbb2f23b41b74af78a74",
  "spooned_from_behind@1": "3178a4755a7e3f2f71783deca9fe0e21c18a2584b7e4ae4777cbe841f4d192b2",
  "pressed_to_wall_facing@1": "18d42a732433811a0bdaec2eee54ea9d2a93c3531b1bede30a37fccfaff7466a",
  "pressed_to_wall_away@1": "f7514817593a4601186328b37082cec452d5dbc7ba409ef8b8de95b8743aca6f",
};

describe("the staging surface forms", () => {
  it("digests the wording in use, so a text edit cannot pass unnoticed", () => {
    const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

    // A digest over a COPY of a template would prove only that the copy had not moved. The
    // artifact and the registry's sentence have to be the same string for any of this to bind.
    for (const id of sceneStagingOrder) {
      expect(sceneStagingSurfaceFormTable[id].text, id).toBe(sceneStagings[id].template);
    }

    expect(findSceneStagingSurfaceDigestMismatches(sceneStagingSurfaceFormTable, sha256Hex)).toEqual([]);
  });

  /**
   * Falsified against the edit the digest check lets through: change a template's text and its
   * digest together, leave `revision: 1`, and the check above stays green while every
   * measurement filed under `@1` becomes a claim about a sentence that no longer exists. This
   * fails on exactly that edit, because the ledger's `@1` still holds the bytes `@1` meant.
   */
  it("pins every revision to the bytes it has always named", () => {
    for (const id of sceneStagingOrder) {
      const row = sceneStagingSurfaceFormTable[id];
      const revision = `${id}@${String(row.revision)}`;
      const pinned = SURFACE_REVISION_LEDGER[revision];
      expect(pinned, `${revision} has no ledger entry — a new revision must be appended, never repointed`).toBeDefined();
      expect(row.digest, revision).toBe(pinned);
    }
  });

  /**
   * The ledger may only grow. A revision that leaves it takes its measurement's meaning with
   * it, so a shrinking ledger is a rewritten history rather than a tidy-up.
   */
  it("keeps a ledger entry for every arrangement", () => {
    for (const id of sceneStagingOrder) {
      expect(Object.keys(SURFACE_REVISION_LEDGER).some((key) => key.startsWith(`${id}@`)), id).toBe(true);
    }
  });
});
