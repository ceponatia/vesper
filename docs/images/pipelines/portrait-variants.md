# Portrait variants

Pose / outfit / expression / setting / `nsfw test` variants of the canonical avatar, rendered
as reference edits through **the New Variant picker's model** (the registry filtered to
`canEdit`; default `civitai/qwen-image-2.1`, shared with scene images). The identity
reference(s) come from the identity-pack service
([../identity-packs.md](../identity-packs.md) — provenance on `meta.identityReferences`, a
blocked pack refuses the render). The prompt is the **compiled prompt program** over the
character's standalone cut (`buildVariantCut` → the lane's program, `server/images/variants.ts`),
the lane's only prompt path ([../character-prompts.md](../character-prompts.md)).

## The cut

`buildVariantCut` runs the same standalone assembly the avatar lane uses
(`standalone-subject-visual.ts` — one snapshot of the character sheet, one selection pass, one
digest realized from that selection) under the edit's fixed viewpoint, `VARIANT_EDIT_CAMERA`:
facing the viewer at **full-figure** distance, camera id `variant_edit`. A pose, setting or
bench restage is not a waist-up portrait, and below-waist morphology — a tail, digitigrade
legs — is exactly the anchor the edit must not lose, so a waist-up frame would cut it. The
digest's consent gate stays shut (`intimateAllowed: false`).

The lane **loads the character's default wardrobe** for one reason: the camera's per-location
perception and the exposure readout must come from the saved outfit, not from an assumed-bare
body. No garment **name** reaches this prompt — the reference image shows the clothes. A
failed or unreadable coverage load degrades to fully covered, never to a bare body
([avatars.md](avatars.md) §The wardrobe). A cut that throws **fails the row before provider
spend** with `images.variant.visual_cut_failed`.

## The program

Once the final resolved profile and the final identity references are known, the lane compiles
through the character seam as lane `variant`, task `variant`: a cast of one, every reference
bound to the subject (each one is the subject's own identity pack, so each names the one person
the variant is of), the operation `variantChangeOperation(kind, instruction)`, and
`refuseOnMissingRequired: true` — an identity-critical lane refuses on a lost anchor rather than
rendering a stranger.

Resolution runs on the **final** resolved profile and is keyed on the model slug as well as the
profile key. Every variant profile the picker offers shares the key `variant-standard` — Qwen
Edit 2511, Seedream 4.5, Seedream 5 Lite, Wan 2.7, SDXL PuLID — and each resolves its own
model's dialect; a binding keyed on the profile alone would hand one endpoint's packs to the
other four. The compiled prompt describes its references and picks its identity-lock wording by
their count, so it cannot be built before the final send list is known.

`characterPromptTransport(compiled)` supplies the compiled positive text, also the row's stored
`prompt`, and puts the compiled exclusions on `controls.negativePrompt` for the version's probed
field. The lane supplies the resolved profile, references, target and LoRA selection to the
[shared execution path](../providers/render-intents.md). Each attempt uses its reserved image
ID as the run ID. The portrait list and detail return the [owner-safe run report](avatars.md).

A render with nothing to compile — demo mode, no resolved model, a cut that would not
assemble, a failed bench route, a refused pack — compiles no program; each of those fails or
draws its own way. A compiled render records `meta.promptProgram` and `meta.worldState` beside
the `meta.visualState` provenance the cut recorded at reserve time.

| Answer     | What the lane does                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------- |
| `compiled` | sends exactly the compiled prompt and the references it planned                                                       |
| `refused`  | fails the row before provider spend with the program's own refusal                                                    |
| `unbound`  | fails the row before spend — `images.variant.program_unbound` (warn) — naming the model, task and profile key to bind |

A program that resolves a binding and then cannot compile never falls back to anything: a
bound lane that quietly rendered something else would hide a configuration fault behind an
acceptable-looking picture.

## What the digest adds is deliberately narrow

Owner ruling 2026-08-25: the digest contributes the body-shape anchors — species feature groups
and anatomy departures, the horns/wings/tail an edit model "corrects" away — and the cataloged
distinctive marks, and nothing else.

Hair and eye colour are **reinforced in text** beside a reference whose appearance revision
is unknown or differs from the cut's; a reference stamped with the cut's own revision preserves
hair and build from the image instead and the text omits them. On an instruction editor
the text owns hair, build, wardrobe and pose, and the reference is authoritative only for what
the bound endpoint declares — face, skin tone and apparent age on Qwen Image Edit 2511 — so the
request-aware selection drops those optional facts for the referenced subject and keeps the rest
([../character-prompts.md](../character-prompts.md) §Identity on a reference-anchored render).
The subject named by the required identity reference carries the seam's synthesized **identity
anchor**, and the bound endpoint's dialect words the lock. The apparent-age claim is the
adapter's, required and text-authoritative ([avatars.md](avatars.md) §Apparent age).

## The change contract

The requested change reaches the program as the operation's **change contract**
(`characterChangeContract`), never as prose the lane wrote: the admin's instruction is its
value, and the kind's concept (`VARIANT_CHANGE_CONCEPTS` — `pose` → `subject.pose`, `outfit` →
`subject.wardrobe`, `expression` → `subject.expression`, `setting` → `location.identity`,
`nsfw_test` → `subject.pose`) is the sole input to the **preserve set**: every required anchor
whose concept the change does not name is preserved, so an `outfit` variant releases the
wardrobe and a pose variant keeps it. The concept never reaches the prompt text; it rides as
claim metadata into the program fingerprint.

## Promotion

Variants accumulate in the character's portrait studio, and any variant can be promoted to
canonical avatar. **Promotion is owner-strict inside the service**
(`promoteVariant(characterId, imageId, ownerId)`): the route's `findOwnedCharacter` gate stays
as defense in depth, but the service re-matches BOTH the character row and the image row on
`ownerId` in the same query as the id before writing, and only then checks the
`entity_kind`/`entity_id` link and `status: ready`.

Ownership is never inferred from the polymorphic entity linkage — repointing an owned image at
someone else's public character buys nothing, the same trust boundary as the file-serving gate
in [../asset-registry.md](../asset-registry.md). Rejections return `{ ok: false, error }` with a
foreign row reported as a plain "not found" (no not-yours signal) and a `log.warn` diagnostic
(`images.promote.*`).

Promotion moves the portrait **candidate** and nothing else: the character's identity source and
its identity pack stay on the last accepted portrait until the owner accepts the promoted one,
which is what prepares the pack
([../identity-packs.md](../identity-packs.md) §The source is the ACCEPTED portrait).
So a promoted variant is visible everywhere the portrait is shown, while the
face every identity-critical render receives is unchanged until it is accepted.

Variant edits use the accepted portrait's identity pack as their source. Re-rolling from that
pack avoids compounding identity drift across edits.

## Recovering a paid output

A failed variant whose render was billed but whose output never arrived — the download failed, or
the process died mid-download — keeps the workflow and the output under `meta.render`, and reads
`recoverable: true` in `GET /api/characters/:id/portraits`. `POST /api/images/:id/recover` fetches
that output again and stores it on the same row, free and with no new render
([../asset-registry.md](../asset-registry.md) §Recovering a paid output in place). The variant
becomes `ready` where it already sits in the studio; nothing is promoted and no pointer moves.

## The `nsfw test` anatomy bench

`nsfw test` (`NSFW_TEST_VARIANT_KIND`) is the studio's anatomy bench, and the only variant kind
that may change its own model. It takes the intimate route
([../providers/loras.md](../providers/loras.md) §The intimate route), resolved from the picked
variant profile by `server/images/nsfw-lora.ts` for this lane, the chat scene lane and the
`bare` reference view alike:

- On a model the route's policy lists — Civitai Qwen Image 2.1 — the bench renders on the picked
  profile itself, carrying that model's curated anatomy LoRA only when one resolves. That model
  draws the anatomy unaided, so the no-LoRA render is the test.
- On every other model it pairs the picked profile with the registered
  `qwen/qwen-image-edit-2511` row and the same builtin `image_loras` row the chat scene lane
  uses, at that row's curated scale (the row's `allowedTasks` covers `scene` and `variant`).

The route is decided **before** the row is reserved, so the row records the model it runs on,
and binding resolution runs on the final resolved profile.

**The bench is age-gated, on every model** (owner ruling 2026-10-01). Unless the character's
`identity.apparent_age` resolves to an adult by `imageAgeAllowsIntimate` — the same rule the
reference-view plan applies to a `bare` view
([reference-views.md](reference-views.md) §The age gate) — the row fails before any route is
resolved, any pack is read or any provider is called, with
`images.variant.nsfw_test_age_gated` (warn) and the owner-facing reason "the anatomy bench
renders only a character whose apparent age resolves to an adult". A minor band and an
unresolved age both fail it. The gate reads the same character row the cut is built from, so the
gate and the prompt cannot disagree. Ordinary variant kinds are not gated by the bench — but no
variant of any kind draws a non-adult undressed: the prompt seam refuses a subject who fails the
same rule and whose coverage reads the chest or groin bare
(`image_prompt_program.non_adult_exposed`, [../character-prompts.md](../character-prompts.md)
§Refusals the seam adds), so a non-adult with no saved outfit fails a `pose` or `setting` row
before spend, with the seam's reason asking for a saved outfit.

Unlike the chat lane the 2511 pairing **fails rather than degrades**: a missing model row, LoRA
row or Civitai credential fails the image row with the leg's own message, because a tame render
silently substituted for an explicit one is exactly what the bench is testing against. A
failed bench route compiles no program either — the fallback profile is not the model the
render would have run on. The row records the model slug, the LoRA id when weights were sent,
and the route's own `meta.intimateRoute` record.

A SUCCESSFUL route — with or without a LoRA — also passes `intimateReveal: true` into the
program (§The program), so the compiled prompt states the applicable exposed anatomy the bench
exists to evaluate rather than just the coverage an ordinary variant would state — the same
`subjectIntimateRevealFacts` projection the chat scene lane uses. Covered or inapplicable
anatomy stays out by that projection's own rule.
