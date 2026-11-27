import type { SceneExposureRegionId, SceneViewerBodyPartId } from "@vesper/image-system/authoring";
import type { RegionExposure } from "../items/visibility";

/**
 * The **viewer's own body** in a POV scene image.
 *
 * Scene images are shot through the player's eyes, and until now the player was
 * *absolutely* absent — a useful lie, since the fiction constantly puts their hands on
 * someone and the image couldn't show it. This is the closed vocabulary of what may enter
 * frame as theirs.
 *
 * **A registry, not free text** (CLAUDE.md: registries are the extension point), because
 * which parts exist is a gate list before it is anything else. Two failure modes bound
 * every line here:
 *
 * 1. **Third-person men.** Naming a body part without binding it to the camera makes the
 *    model paint a whole second person into the room. What prevents that is NOT a negative
 *    — "no man in frame" anchors on *man*, exactly as the literal "no camera" once anchored
 *    on cameras. It is **possessive binding** ("the viewer's own") plus **frame geometry**:
 *    a limb cropped by the frame edge and strongly foreshortened cannot be composed as a
 *    standing subject, plus the person-count assertion the operation contract makes over
 *    the cast. That wording is the ENDPOINT DIALECT's, exactly as a camera band's phrasing
 *    is: this registry decides which parts a frame may hold and
 *    `contracts/images/viewer-digest.ts` states them as typed claims, while
 *    image-system’s dialects decide how each endpoint says "foreshortened". A phrase here
 *    would be a second, unread copy of words the prompt takes from somewhere else.
 * 2. **Anatomy through clothing.** `requiresBare` is the gate, and it is deliberately
 *    *coverage*, not judgment — see `resolveViewerParts`.
 *
 * PURE. Adding a part is one entry here plus a wording decision per dialect, which is a
 * compile error until each one makes it.
 */

/**
 * The closed part vocabulary, **shared with the image compiler rather than declared twice**.
 *
 * Which parts exist is protocol: this registry plans with them and `@vesper/image-system`
 * reasons over them, so a second declaration here would let the two sides drift while both
 * kept compiling. The local names are kept so every call site still reads in the app's own
 * vocabulary — what moved is where the union is defined, not what it means.
 *
 * Everything below stays: an intimate flag, a coverage gate and an attribute list are
 * planning, which no compiler has any business owning.
 */
export { sceneViewerBodyPartIds as viewerBodyPartIds } from "@vesper/image-system/authoring";

export type ViewerBodyPartId = SceneViewerBodyPartId;

export interface ViewerBodyPart {
  id: ViewerBodyPartId;
  /** Intimate ⇒ rides only an uncensored route, exactly like the character's own intimate reveal. */
  intimate: boolean;
  /**
   * The exposure region that must read bare/sheer for this part to be renderable at all;
   * `null` ⇒ ungated. Only anatomy is gated — a **clothed** torso or lap in frame is a
   * perfectly good POV element, so those are ungated and simply render whatever they have on.
   *
   * Typed as the shared region vocabulary, which names the same four regions `RegionExposure`
   * is keyed by: a scene fact may cross the render seam naming one, and the coverage values
   * it takes stay here.
   */
  requiresBare: SceneExposureRegionId | null;
  /**
   * The exposure regions this part actually puts ON SCREEN — the ones whose intimate
   * anatomy a render may describe because the frame is looking at them.
   *
   * Distinct from {@link ViewerBodyPart.requiresBare}, which asks whether the part may be
   * drawn at all, and the difference is the whole point: coverage says what the clothes
   * leave uncovered ANYWHERE on the body, and this says what the frame is pointed at. A
   * bare chest under a shirtless torso in frame is describable; the same bare chest is not
   * describable in a shot cropped to the viewer's own lap, however little they are wearing.
   *
   * Empty for every part that shows no intimate region: hands, forearms, thighs and legs
   * are ordinary anatomy, so a frame holding only them describes no intimate anatomy at
   * all whatever the coverage readout says.
   */
  revealsIntimateRegions: readonly SceneExposureRegionId[];
  /**
   * The persona attributes that describe THIS part (slice 4) — so a shot with only the
   * viewer's hands in frame doesn't state their leg hair. Registry ids; unknown ones are
   * ignored downstream. `skin.tone` is added for any part (see `VIEWER_SKIN_ATTRIBUTE_IDS`)
   * — it is the one fact that must not drift between scenes, since arms that change colour
   * shot to shot read as a different person.
   */
  attributeIds: readonly string[];
}

/**
 * Stated whenever the viewer has ANY body in frame: the facts that make the limbs read as
 * one consistent person rather than a stock hand. Deliberately tiny — this rides the
 * prompt budget alongside everything else.
 */
export const VIEWER_SKIN_ATTRIBUTE_IDS = ["skin.tone", "build.frame"] as const;

export const viewerBodyParts: readonly ViewerBodyPart[] = [
  {
    id: "hands",
    intimate: false,
    requiresBare: null,
    revealsIntimateRegions: [],
    attributeIds: ["hands.size", "hands.texture", "hands.nails"],
  },
  {
    id: "forearms",
    intimate: false,
    requiresBare: null,
    revealsIntimateRegions: [],
    attributeIds: ["arms.build", "arms.hair"],
  },
  {
    id: "lap_thighs",
    intimate: false,
    requiresBare: null,
    revealsIntimateRegions: [],
    attributeIds: ["legs.build", "legs.hair"],
  },
  {
    id: "legs_feet",
    intimate: false,
    requiresBare: null,
    revealsIntimateRegions: [],
    attributeIds: ["legs.build", "legs.hair", "legs.length", "feet.size"],
  },
  {
    id: "torso",
    intimate: false,
    requiresBare: null,
    revealsIntimateRegions: ["torso"],
    attributeIds: ["build.musculature", "chest.hair", "skin.markings"],
  },
  {
    id: "genitals",
    intimate: true,
    requiresBare: "pelvis",
    revealsIntimateRegions: ["pelvis"],
    attributeIds: [],
  },
];

export function viewerBodyPartById(id: string): ViewerBodyPart | undefined {
  return viewerBodyParts.find((p) => p.id === id);
}

export interface ResolveViewerPartsArgs {
  /** The proposed part ids (the composer's pick). Unknown ids drop. */
  proposed: readonly string[];
  /** The PLAYER's coverage, computed from their worn items (persona-library slice 8). */
  exposure?: RegionExposure;
  /** Does the render route permit intimate detail? (Uncensored reference edit: yes; the bare-prompt fallback: no.) */
  allowIntimate?: boolean;
}

/**
 * **The gate: the composer proposes, coverage disposes.**
 *
 * The ask was for the composer to withhold anatomy when the player is dressed. This puts
 * the mechanism in code instead, for a reason worth keeping: the composer runs with
 * `allowIntimate: false` whatever model its seam picks — which is *precisely* why the
 * character's intimate anatomy has always been injected at render assembly rather than
 * through it, and stays true however bold the composer model gets (owner ruling
 * 2026-08-10: exposure gating is code's job regardless of the model choice). `exposedRegions(playerWorn).pelvis === "covered"` is a boolean. Wearing pants
 * makes the part **structurally unavailable**: it never enters the plan, so there is no
 * prompt text to leak and nothing to talk the model out of.
 *
 * Three filters, in order — unknown id, then route, then coverage:
 *
 * - an id not in the registry drops (the composer invented it);
 * - an intimate part drops unless the route allows it;
 * - a `requiresBare` part drops unless that region reads `bare` or `sheer`. **Missing
 *   coverage counts as covered** — the same default-shut rule the chat intimate gate uses
 *   (`chatSceneIsIntimate`): a scene that has established nothing earns nothing.
 *
 * Order is preserved and duplicates collapse, so the caller's phrasing stays stable.
 */
export function resolveViewerParts(args: ResolveViewerPartsArgs): ViewerBodyPart[] {
  const seen = new Set<string>();
  const out: ViewerBodyPart[] = [];
  for (const id of withDerivedIntimateParts(args.proposed)) {
    const part = viewerBodyPartById(id.trim());
    if (!part || seen.has(part.id)) continue;
    if (part.intimate && args.allowIntimate !== true) continue;
    if (part.requiresBare !== null) {
      const region = args.exposure?.[part.requiresBare];
      if (region !== "bare" && region !== "sheer") continue;
    }
    seen.add(part.id);
    out.push(part);
  }
  return out;
}

/**
 * Parts whose presence means the shot is **already looking down the viewer's own body** —
 * the only framing in which their genitals are plausibly in view at all.
 */
const LOOKING_DOWN_PART_IDS: readonly string[] = ["lap_thighs", "torso"];

/**
 * Derive the intimate parts the composer is structurally unable to ask for (slice 4).
 *
 * The composer has no intimate vocabulary — it runs `allowIntimate: false` whatever
 * model its seam picks — so `genitals` can never be *proposed*. It has to be
 * **earned**, deterministically, the way the character's intimate reveal is:
 *
 * - the shot must already be looking down the viewer's body (`lap_thighs` or `torso` in
 *   frame). Hands in frame is a hand on someone's cheek, not a view of your own crotch;
 * - and then the ordinary gate still applies — `resolveViewerParts` drops it unless the
 *   pelvis reads bare/sheer AND the route is uncensored.
 *
 * So three independent conditions must all hold, and the two that matter (coverage, route)
 * are code, not judgment.
 *
 * **The rule stands**, and the reason is structural rather than a preference: the composer
 * cannot propose the part, so without a derivation there is no path by which the viewer's
 * own intimate anatomy could ever reach a prompt, and `viewer.intimate_anatomy` would be a
 * concept nothing can produce. The premise it derives from is the only framing in which the
 * part is in view at all, and both hard gates still run over the result.
 */
function withDerivedIntimateParts(proposed: readonly string[]): readonly string[] {
  const lookingDown = proposed.some((id) => LOOKING_DOWN_PART_IDS.includes(id.trim()));
  if (!lookingDown || proposed.some((id) => id.trim() === "genitals")) return proposed;
  return [...proposed, "genitals"];
}
