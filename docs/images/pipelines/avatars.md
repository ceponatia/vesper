# Avatar generation

The canonical portrait, text → image. Its prompt is the **compiled prompt program** over the
character's standalone visual cut (`buildAvatarCut` → `buildAvatarProgram`,
`server/images/avatar.ts`), the lane's only prompt path
([../character-prompts.md](../character-prompts.md)). Nothing in this lane phrases a character
from prose: the cut states what is true, the seam compiles it, and the bound endpoint's dialect
words it.

## The cut

`buildAvatarCut` is the standalone assembly (`standalone-subject-visual.ts`, shared with portrait
variants) under the portrait studio's fixed camera, `AVATAR_PORTRAIT_CAMERA` — facing the viewer
at medium distance, which reads as the `waist_up` framing band — fingerprinted under the camera
id `portrait_studio`:

- one snapshot of the character sheet (scope `standalone_character` — resolved attributes plus
  the realized body, projecting species feature groups and cataloged distinctive marks);
- a **read token** minted from the character row's `authoringRevision` plus every wardrobe row read
  for the render (`standaloneCharacterReadToken` — an edit to either mints a different token;
  it stands in for a committed cut as the snapshot's cut id and the provenance's
  committed-cut name);
- **one coverage-aware selection pass** bound to that camera, with the digest's consent gate
  shut (`intimateAllowed: false`); and
- a digest realized from that exact selection, never a re-select.

A `StandaloneSubjectCut` is the realized digest, its `meta.visualState` provenance, the
resolved attributes, the realized body and the canonical coverage readout — the vocabulary the
seam compiles a subject from. The provenance merges into the row's meta at reserve time,
beside `style`/`model`, so it survives a failed render. A cut that throws **fails the row
before provider spend** with `images.avatar.visual_cut_failed`; the lane never assembles a
different one.

## The program

`buildAvatarProgram` compiles through the character seam as lane `avatar`, task `portrait`,
on the picked profile: a cast of one, **no references** (every portrait profile's reference
policy allows no roles, so identity travels entirely in the digest's own descriptors), the
operation `characterPortraitImageOperation()`, and `refuseOnMissingRequired: true` — a portrait
of a specific character with a lost identity, appearance or morphology anchor is a picture of
somebody else. The shared reference-free completeness policy is owned by
[character-prompts.md](../character-prompts.md) §Reference-free completeness.

A reference-free portrait also requires the applicable stable appearance set:
gender, skin tone, visible hair color and length, eye color, face shape, frame
and weight presentation, plus species or subtype for a non-human subject.
Registry and species defaults may satisfy a missing stored value; anything
still unresolved refuses before provider spend.

Binding resolution is strict on the profile **key**: Qwen Image 2512 carries three portrait
rows (`portrait-standard`, `portrait-fast`, `portrait-quality`) whose packs stay separately
promotable, and SD 3.5 Large carries two, so a key with no row resolves `unbound` rather than
borrowing a sibling profile's pack pins.

What reaches the provider is `characterPromptTransport(compiled)`: the compiled positive text,
which is also the row's stored `prompt`, plus the compiled exclusions on the normalized
`controls.negativePrompt` when the program compiled any. Prompt length is the binding's own
prompt budget (`imagePromptBudgetFromBinding`, `@vesper/image-system`), applied inside the
compile; the fitter protects the mandatory floor.

The seam's three answers, none of which is a second prompt:

| Answer     | What the lane does                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------- |
| `compiled` | sends exactly the compiled prompt                                                                                    |
| `refused`  | fails the row before provider spend with the program's own refusal                                                   |
| `unbound`  | fails the row before spend — `images.avatar.program_unbound` (warn) — naming the model, task and profile key to bind |

Demo mode compiles nothing and draws the monogram; the row's `prompt` then carries the
monogram's own label, so it describes the picture that was drawn. A failed row carries no
prompt at all.

## What the program states

The digest carries the species feature-group **morphology** — the anchors an image model
"corrects" away, the "human wearing fake wings" failure — the cataloged recognition marks and
the registry-backed image appearance selected for this camera. The shared projection remains
independent of the deliberately narrow recognition catalog; its class, filtering, formatting,
provenance, replacement and completeness rules are owned by
[character-prompts.md](../character-prompts.md) §Registry-backed image appearance.

For this reference-free lane, applicable core appearance facts are mandatory. Saved values such
as platinum hair and blue eyes travel through the real cut and adapter into the compiled prompt;
the row stores that compiled text and `characterPromptTransport` sends the same text to the
provider. A missing applicable core value enters the program's `missingRequired` record and the
strict avatar compile fails the row before rendering. There is no route-local prose fallback.
Non-visual attributes (`kind: "sensory"` — voice, scent, taste) and `excludeFromPrompts`
fields never reach an image prompt.

The **waist-up frame** is the camera's, not a lane-side filter: the `waist_up` band decides
which optional facts the selection keeps and which regions the adapter's exposure claims may
name. Full-figure-only height, leg, hand and surface detail stays out, while required core facts
and signature feature morphology remain protected. An applicable chest build may be stated; on
a body with breasts, `breasts.size` replaces `chest.size` and may state the coverage-safe bust
silhouette through clothing. Other intimate breast detail remains gated. The lane maintains no
omit list of its own.

The operation states the honest default style — a photographic medium and no descriptors. The
studio's `realistic`/`stylized` toggle is recorded on the row's meta and does **not** become a
style claim: it would state the medium twice, in a channel the collision linter cannot
reconcile with the pack's rendering intent.

## Apparent age

Apparent age is the adapter's own **required** `subject.apparent_age` claim, made from the
`identity.apparent_age` attribute through the image age vocabulary (`imageAgeBandPhrases`)
on every lane whose policy states it — the avatar, the variant and the chat look; a scene
omits it ([../character-prompts.md](../character-prompts.md) §Apparent age per lane). The
**image age floor** and the narrative/visual
age split are owned by [../../contracts/attributes.md](../../contracts/attributes.md)
§Starter vocabulary: an adult band states explicit adult wording; a minor band the registry
recognizes states **nothing** — a designed suppression, never a missing anchor; an absent or
unrecognized value fails the mandatory age segment closed, so an identity-critical lane refuses
before provider spend.

The claim is deliberately **text-authoritative** on the edit lanes. Qwen edits re-synthesize
skin with a texture-amplifying prior, and "preserve apparent age" preserves the model's own
**over-estimate** of an age-ambiguous reference (sunglasses hide the eyes; tan + toned reads
older), compounding a step older per edit generation with nothing ever pulling it back —
unlike the identity anchor, where the reference wins. Where the age claim lands relative to
the identity lock is the dialect's own emission order.

## Species, style, and what never reaches an image prompt

A non-human character's species reaches the prompt as its feature-group morphology. The
authored generic `appearance` description is deliberately **omitted** — the feature attributes
already carry the morphology, and that text goes to the character forge instead. The **bio is
omitted** (no visual signal).

The image prompt also **omits the registry `promptHints`**: those are narrator/inference
guidance ("state apparent age as an impression…"), and an image model reads a hint's concrete
example ("late thirties") as literal subject detail, anchoring every face to it. `promptHints`
feed the narrator only (`engine/scene.ts`).

## The wardrobe

The lane loads the character's **raw default wardrobe** (`loadDefaultWardrobeWithRevisions`,
coverage included — the same load whose row revisions feed the read token) and hands it to
the cut as worn inputs (`toWornInputs`, `avatar-wardrobe.ts`). That one list is the source of
BOTH halves of what the camera may see: the canonical region exposure the adapter states as
authoritative `subject.exposure` claims, computed once over the **full** wardrobe, and the
camera's per-location perception (`portraitPerception`), which gates optional facts at
covered locations — a chest tattoo under the saved outfit goes unstated rather than asserted
onto a body nobody could see. Covered regions are silent; silence is the covered statement.

The standalone cut materializes its visible default outfit through the same
wardrobe-owner contract as a chat-backed cut. The full wardrobe still owns
coverage and hair concealment, while only garments intersecting the camera frame
become `subject.wardrobe` facts: a waist-up portrait names the kimono and omits
the slippers. A confirmed empty outfit contributes no garment. A failed or
coverage-unreadable load contributes no garment identity because visibility
cannot be established safely.

**A failed or unreadable wardrobe is unknown state, never a bare body**
([../../resilience.md](../../resilience.md)). A thrown load (`wardrobeUnavailable`, warn
`images.avatar.outfit_load_failed`) or a loaded row whose `coverage` column would not parse
(`coverageUnreliable`, warn `images.avatar.coverage_unreadable`) degrades BOTH halves of the
read from one flag: the exposure readout falls to fully covered (the prompt stays silent about
exposure), and the camera's perception reads a fully-covering stand-in wardrobe so optional
facts at covered locations go unstated. Identity and morphology stay resolvable because the
mandatory selection lane never consults perception. A genuinely empty wardrobe — a successful
load with zero rows — still states its bare regions.

## Model switch

Next to Generate portrait, the studio warns if the character’s default outfit has no items.
Other saved outfits do not count unless made the default. The warning does not block generation
or change the chosen model.

The portrait studio offers **two** pickers, both reading the registry
([../providers/README.md](../providers/README.md)) rather than a code-side key union: the
canonical-avatar picker lists models with `canGenerate` and the New Variant picker lists models
with `canEdit`, so an edit-only model such as `qwen/qwen-image-edit-2511` can never be asked to
invent a portrait from nothing. Defaults are `qwen/qwen-image-2512` for a new portrait and
`qwen/qwen-image-edit-2511` for variants and scenes (owner ruling 2026-08-05).

Both pickers send a model **id**. An id that no longer exists — a deleted row, or a legacy
pre-registry key — degrades to that task's default profile at render rather than failing
(`resolveImageProfileForTask`). `images.meta.model` records the winning `replicate/<slug>`.
"Uncensored" is the safety checker disabled, the codebase default, and is only ever sent to
models whose schema declares that input; a missing `REPLICATE_API_TOKEN` fails the row with
that message. Aspect is 3:4 for every portrait — negotiated per model, cropped when the model
has no exact 3:4 ([../providers/README.md](../providers/README.md)). Every image lane is
Replicate; OpenRouter stays for text only.

## Intimate-anatomy gating

The portrait studio is **intimate-detail-free by rule**, at two owners: the cut's selection runs with
the consent gate shut (`intimateAllowed: false`), so no intimate anatomy enters the digest
whatever the default outfit exposes, and the program passes no `intimateReveal`, so the route
projects none beside it. The `avatar.test.ts` field-policy pin holds both — the defect is a
one-line one, and the picture it produces is a nude portrait of a character whose sheet merely
lists their anatomy. The one ordinary exception is the applicable chest or
breast size as a clothed silhouette; nipples and every other intimate detail
remain absent.

Intimate anatomy is **scene-render-only** ([scene-subjects.md](scene-subjects.md) §Subject body
reveal). Non-intimate **`chest.hair`** stays exposure-gated in the avatar — selected only when
the torso reads bare or sheer, never under clothing.

## The job and the studio

A finished avatar becomes the character's portrait **candidate** and nothing more: it is what the
studio, the library card and the chat strip show, and it derives no identity reference. The
character's identity source moves only when its owner accepts the portrait, which is what prepares
the identity pack
([../identity-packs.md](../identity-packs.md) §The source is the ACCEPTED portrait).

The editor saves before queueing and sends the acknowledged `authoringRevision`. The route reserves
that exact revision and an immutable character snapshot in a short transaction before budget
admission, records both on the `avatar` job, and releases the row lock before provider work. A
changed revision returns a recoverable conflict without spending a render.

The avatar runs as an `avatar` job. The pending image row is reserved **inside** the job (after
the queue route's 202), so `GET /api/characters/:id/portraits` returns the rows plus a
**`rendering`** flag — a live `avatar`/`portrait_variant` job for the character, via the
staleness-bounded jobs check (`hasLiveCharacterJob`). The studio polls while either a pending
row or the flag says work is in flight, showing a painting tile through the stretch before the
pending row exists, the same shape as the conversation page's scene polling.

The canonical avatar uses the reserved image ID as its image-system run ID. The request ID,
candidate group, job ID, and individual outcomes have distinct roles. A settled job can include
failed rows. The portrait detail
(`GET /api/characters/:id/portraits/:imageId`) and portrait list return the viewer-safe
`meta.runReport` on generated avatars and variants. Legacy rows can omit it.

Open **History** beside **Upload image** to see past candidates and variants. Failed candidates
remain in the modal with an owner-safe explanation. The host keeps the
existing internal attempt record and recovery metadata. Portrait responses project recovery
eligibility without exposing workflow and blob IDs, cleanup tokens, or provider error bodies.

**A paid output is recovered, never rendered again.** A failed avatar whose render was billed but
whose output never arrived reads `recoverable: true` in `GET /api/characters/:id/portraits`, and
`POST /api/images/:id/recover` stores that output on the same row, free and with no new render
([../asset-registry.md](../asset-registry.md) §Recovering a paid output in place). The recovered
avatar is a ready **candidate**: recovery never moves the character's portrait pointer (owner
ruling 2026-10-02), even for a single-candidate Generate whose render would have; the owner
promotes it with the existing action. The studio also shows the **canonical avatar's prompt** in a
read-only box between the generation controls and the variant form, sourced from
`images.prompt` and updated when a variant is promoted — null when there is no avatar or it is
an uploaded image (`meta.source: "upload"`, which carries no generation prompt).

## Best-of-two candidates and explicit retries

A player may ask for **one portrait** (the default) or **two candidates** — the player ceiling;
three or more stays admin-only, and best-of-N never runs automatically for scenes. Two
candidates compile the program **once** and run `runImagePipeline` **twice, sequentially** (so
a failed first render never orphans a group), each reserving its own row with `meta.candidates:
{ group, index, of: 2 }` under one freshly minted group id. Neither candidate's `onReady`
claims `characters.avatarImageId`: a two-candidate request claims **nothing**, and the player
chooses between the two through the studio's existing **promote** action, exactly the way a
variant is promoted to canonical. A single-candidate generation — the common case, including
every plain "Generate portrait" and "New variation" retry — keeps today's auto-claim byte for
byte.

The request also carries an optional caller-minted id, stamped on every row it reserves as
`meta.request: { id, candidates }`. Nothing server-side reads it back — it exists so a caller (the
portrait studio) can judge ITS OWN request's completion by which rows carry the id it just sent,
rather than the canonical pointer (which a two-candidate request never claims) or a snapshot of
what existed before the request (wrongly empty before that caller's own view of the history has
ever loaded).

**Regenerating** offers two explicit semantics, never a silent default. **New
variation** asks for a fresh sampling attempt (an optional lineage pointer
in `images.sourceImageId` and `meta.retry.sourceImageId`, no seed replay).
**Same composition** asks to reuse a specific prior portrait's exact
settings, including its seed when the eligibility table below allows it — a
**reproducibility request, never a pixel guarantee**
([../providers/render-intents.md](../providers/render-intents.md) §Seeds and
the render record). A same-composition request always renders exactly one
image; asking for two candidates of the same composition is refused
(`avatar.replay_single`) before anything is reserved, because a replay is one
render by definition. Demo mode compiles no program at all, so a
same-composition request there has nothing to check against; it refuses as
`demo_mode` through the same path rather than rendering an unrelated
placeholder and calling it a replay.

Every retry records which semantics it used on the row's `meta.retry: { mode, sourceImageId?,
seed?, pinnedVersionId? }`, regardless of whether the render that follows succeeds — but the
source is recorded only once it is trusted: an eligible same-composition replay's source, or a
`new_variation` pointer this owner's character actually owns. `pinnedVersionId` is present
(even as `null`) only on an eligible same-composition replay: it is the exact version the replay
sent as `intent.versionId` — the source's own recorded version, whatever the app currently pins
— or `null` when the source ran with none recorded, in which case the replay follows the
floating latest exactly like the source did. A REFUSED same-composition attempt records its mode
alone — never the named source, a seed, or a pin — so a request naming another owner's, or a
nonexistent, image id never leaves that id (or the fact that it was probed) on
`images.source_image_id` or `meta.retry.sourceImageId`. `meta.render.seed` stays the render's own
effective seed — `null` when the endpoint has no seed binding for this model, which the studio's
tile caption states as **"Unseeded variation"** rather than implying a seed was silently dropped.

### Same-composition eligibility

A same-composition retry is refused, before any provider spend, unless every
row of this table holds. Demo mode compiles no program at all, so `generateAvatar`
(`server/images/avatar.ts`) decides `demo_mode` itself, before there is anything
for the table below (`server/images/avatar-replay.ts`) to check:

| condition                                                                                                                                           | refusal (if not met) |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| the request is not in demo mode (checked by the caller, not the table)                                                                              | `demo_mode`          |
| the source is a ready `avatar`-kind row of this character, owned by this caller                                                                     | `source_unavailable` |
| its `meta.render.seed` is a recorded number                                                                                                         | `no_recorded_seed`   |
| its `meta.render.modelSlug` and `.profileId` equal the currently resolved model and profile                                                         | `model_changed`      |
| when the app pins a version today, it equals the version that produced the source (its provider echo, falling back to what it originally requested) | `version_changed`    |
| the freshly compiled program's fingerprint could be read at all                                                                                     | `program_unrecorded` |
| that fingerprint equals the source's `meta.promptProgram.programFingerprint` (appearance, wardrobe, world state or prompt has not moved)            | `world_changed`      |

A same-composition replay PINS EXPLICITLY: it sends the version that provably produced the source
(`meta.render.executedVersionId`, the provider's own echo, falling back to `requestedVersionId` for
a row whose provider echoed nothing) as `intent.versionId`, so the wire runs exactly those weights
rather than hoping a bare slug's floating latest still matches. The version_changed refusal fires
only the OTHER direction — the app has since committed to a DIFFERENT version than the one that
produced the source (a probed version, a slug pin, or both agreeing) — because holding the source's
old version would then silently run weights the app no longer endorses. An app that pins nothing
today is always eligible on this dimension and simply replays the source's own version, whatever it
was, including "nothing recorded" (`meta.retry.pinnedVersionId: null`), which floats along exactly
like the source render did — still a reproducibility request, never a pixel guarantee.

A refusal fails the row with the reason's sentence and records
`images.avatar.replay_refused` — never a silent fallback to a new variation.
The portrait studio's `GET /api/characters/:id/portraits` reports the CHEAP
half of this table per row as `replay` (seed recorded; model, profile and
version still current) — never `world_changed` or `program_unrecorded`, since
no program is compiled at list time — so the Regenerate menu can disable
"Same composition" with a reason before the player even asks; a world-state
change surfaces only as the request's own refusal, once a program actually
compiles. That resolution follows an optional `modelId` query value, the
studio's current profile-picker selection, so a portrait rendered on a
non-default profile is judged against the profile actually in use rather
than always the task default; omitted, it keeps resolving the task default.
Portraits send no references at all (every portrait profile's reference
policy allows none), so the issue's "missing reference" refusal arm is
structurally impossible on this lane.
