# Chat image lanes

The three chat-scoped asset kinds beside the scene itself: the character's selfies, the cached
look and place reference anchors, and the player's uploaded photos. This page owns their
**render mechanics**; the lane's triggers, gates, cooldowns and lifecycle are
[../../character-chat/images.md](../../character-chat/images.md).

## Selfies

`meta.flavor: "selfie"` on kind `scene`: the chat scene pipeline
([scene-images.md](scene-images.md)) with the shot's **capture mode** set to `selfie` — the
subject's own phone camera, arm's length or a mirror, aware of the lens. It is a member of the
closed capture-mode choice rather than a flag on the first-person rule, because a selfie is as
far from POV as it is from an observing camera: the subject's own arm is holding the lens. The
route decides it before the plan is composed and the plan carries it, so the composer never
sees it and a confused answer cannot un-selfie a render the player asked for
([scene-framing.md](scene-framing.md) §Whose eyes the shot is through). A selfie's cast is
trimmed to the sender, so the shot's person-count assertion says one.

Selfies are **always the identity-locked reference route** (owner ruling): the per-chat
`scene_model` text-to-image pick is ignored. The staged arrangement and the possession clause
both drop out with the mode — a selfie has the subject's own arm on the lens, so neither a
two-body geometry nor a viewer-limb binding is true of it
([scene-framing.md](scene-framing.md) §Intimate staging).

A **retry-once failure policy** replaces the ladder's silent degrade: classify the first failure
(`classifyImageFailure`), retry once — a content rejection with a sanitized plan, exposure and
intimate phrasing stripped, including `staging`; a transient failure as-is — drop the failed
first row, and let a second failure stand as a debuggable `failed` row. Diagnostic:
`images.selfie.retry` (info).

**A paid scene or selfie is recovered, never rendered again.** A failure that already declares a
non-automatic disposition — an undelivered paid output among them — is not retried. A failed
scene or selfie whose render was billed but whose output never arrived keeps the workflow and the
output under `meta.render`, and reads `recoverable: true` in `GET /api/chats/:chatId/scene`, for as
long as the output can be recovered. `POST /api/images/:id/recover` stores that output on the same
row, free and with no new render
([../asset-registry.md](../asset-registry.md) §Recovering a paid output in place); while it runs the
row reads `pending`, and once it lands the scene is drawn under its anchor message like any ready
scene. The Gallery lists only ready scenes, so it shows the recovered image and never the offer.

## The look anchor

`kind: "chat_look"` is an identity-locked reference edit wearing the archivist-tracked outfit,
its identity reference(s) sourced from the identity-pack service
([../identity-packs.md](../identity-packs.md)).

Its prompt is the **compiled prompt program over the conversation's committed cut**
(`buildChatLookCut` → the mint's program, `server/images/chat-look.ts`), the mint's only prompt
path ([../character-prompts.md](../character-prompts.md)). The cut is this character's committed
chat cut as the shared factory hands it over (`chatVisualStateShadowInput`), realized under the
look's fixed studio viewpoint `CHAT_LOOK_CAMERA` — facing the viewer at medium distance, the
`waist_up` band, camera id `chat_look_studio` — rather than a committed scene camera, because
a look keyed to whatever the fiction's camera was doing would invalidate on every shot change.
The read is `committed_cut` on the cut's own id: the cut id IS the staleness check.

The program compiles as lane `chat_look`, task `chat_look`, with every reference bound to the
subject (each is the subject's own identity pack) and `refuseOnMissingRequired: true`. The
outfit reaches the prompt as the operation's **change contract** on `subject.wardrobe`
(`characterChatLookImageOperation`): the tracked outfit text, or `nothing` for an undressed
character, or a simple casual outfit when the conversation settled on nothing in particular —
an empty outfit is a real instruction, not a missing one. No intimate reveal is passed, and the
digest's consent gate stays shut.

Like its sibling edit lane ([portrait-variants.md](portrait-variants.md)) the mint states no
identity descriptors: it gains the digest's body-shape anchors — horns, wings, tail — and the
seam's identity anchor, while hair, eye and skin color come off the reference photograph.

**The minted row records the appearance it drew.** The compiled program's meta carries the cut's
appearance revision, so the anchor every later scene in the conversation composes from can say
what it shows, and a scene anchored on it preserves that hair and build from the image instead of
restating them ([../character-prompts.md](../character-prompts.md) §Identity on a
reference-anchored render). The look loader hands the stamp to the scene beside the bytes, because
`chatLookKey` does not hash it: a look whose key still matches can predate an appearance change
the key's own inputs never saw, and the stamp is what tells the two apart.

**For a fixed look key the compiled prompt is a function of the key's inputs alone.** The
committed cut carries more than `chatLookKey` hashes — the current layer (body-surface wetness,
garment condition and arrangement, active conditions, a ruled meter's visible effect) and body
language — and a program that stated them would send two prompts under one key: the cached
anchor goes stale for a fact that never moved the key, or a transient state (wet hair, a slouch)
is baked into the reference every later scene composes from. The omission is a **pack
suppression, not a lane-side filter**: the chat-look binding
(`binding-qwen-2511-chat-look-v1`) compiles through its own positive pack,
`pack-qwen-2511-positive-chat-look-v1`, which is the endpoint's shared pack with
`subject.current_state` and `subject.body_language` suppressed and nothing else changed, so the
row's `promptProgram.positivePackVersionId` names what the anchor was compiled without. The
mint filters no fact after the assembly: what the assembly projects for the look subject, the
pack alone decides. Presentation-layer facts — hairstyle, makeup, grooming, nails, cosmetic
marks — project as `subject.current_state` too and leave with it; the key does not hash them
either, and the scene lane states the current cut over the anchor at render time. What the
anchor states is the identity, age and morphology anchors, the wardrobe band with its
hair-concealment fact, and the coverage statement — the outfit-true, identity-locked reference
the scene lane wants from it. Neither suppressed concept is ever mandatory, so the suppression
never refuses a mint.

**The look cut is a one-subject cut resolved over the layers the key hashes.** Two things the
shared cut carries are beyond any pack suppression's reach, and `buildChatLookCut` withholds
them before the shadow assembles (`chatLookSubjectCut`):

- **A second subject.** The shared factory files the player's worn garments and recorded body
  language under the player subject, and a garment left in the room under the scene subject.
  Each becomes a digest subject with nobody's owners behind it, and the identity-critical
  compile refuses on its missing age and coverage anchors — so a coat over a chair, or the
  player's posture, would leave the chat with no anchor at all until it changed. The look cut
  carries no player subject and no scene subject, and its scene map keeps only the look
  subject's own participant, so the snapshot names one person; the subject's own body language
  still projects and the pack suppresses it. The anchor therefore states no setting: the cut
  projects no room, and the mint passes no location, so no `location.*` concept reaches the
  compile.
- **The condition layer's attribute overlays.** A condition's `attributeEffects` resolve above
  the narrative overlays the key hashes, and the morphology band reads every attribute in its
  group, so a wing carriage or a grooming standard overlaid by a condition moves the prompt
  while the key stands. The conditions keep their own current-layer facts (the pack suppresses
  those) but hand the assembly no effects: the projection and the adapter's resolve both run
  base → persisted narrative overlays and nothing further.

Every refusal happens **before reserving a row**, so an ineligible chat accumulates no failed
rows and simply retries on the next outfit or appearance change. A caller with no committed
cut to give — a missing `chat_participants` row — refuses with
`images.chat_look.visual_cut_missing`: there is no second prompt system to phrase an anchor
from, and a plausible face minted from a string would be one every later scene composes from.
A cut that will not assemble refuses with `images.chat_look.visual_digest_unavailable`; a
refused program mints nothing; a chat-look profile whose model has no active binding refuses
with `images.chat_look.program_unbound`, naming the row to add. What a successful mint sends is
`characterPromptTransport(compiled)`: the compiled prompt plus the compiled exclusions on the
normalized `controls.negativePrompt`.

`chatLookKey` is the sorted worn item ids + an overlay string the wardrobe resolve leaves empty + the coverage fingerprint +
appearance overlays + the garment fingerprint (worn instances, presentation bands, wetness,
deposit and damage presence — appended only when the actor is modelled) + the resolved
hair-occlusion band (a `partial` or `full` band adds a term; `none` keys exactly as a chat with
no band), keep-latest
**per character** — the
loader, the freshness check and the purge all scope on `entityId`, because a chat-wide read
hands one roster member's look to another and a chat-wide purge makes two cast members evict
each other's anchor on every mint. Scenes and selfies anchor on a fresh look instead of the
always-dressed avatar, so render prompts stop fighting the reference's clothes.

## The place anchor

`kind: "chat_place"` is a text-to-image establishing shot of a named place in
scene memory. The job uses that entry's sketch and asks for no people. It can
finish after the player navigates away, but cannot attach to an evicted,
replaced, or already imaged entry. Saving a turn retains a concurrently
published reference for the same entry and sketch generation. Once present,
chat scenes use the existing multi-reference rung (look or accepted portrait,
plus place).

## Reference tracking and recovery

Both anchors are optional background jobs. Settings → Image Models can enable
an independent Chat Look or Chat Place profile for a compatible endpoint;
existing defaults and scene/selfie reference priority do not change. Chat Look
edits the accepted portrait using that character's committed look. Chat Place
starts from text. A pending request is identified by owner and chat plus the
character, accepted portrait and look, or the named place and sketch generation.
Separate places and characters do not suppress each other's work.

For Wiro, Vesper records the private task receipt before polling. A retry of an
unresolved request checks the original output, even after a default change; a
submission without a confirmed response stays held. A result is usable only
after the file is saved and the publication still matches the exact inputs.
Unpublished or recoverable work is not removed by ordinary look replacement.
If the inputs changed, the old result is not attached and its provider files
are not deleted as though it had published. Both anchor kinds are excluded
from the Gallery. Deleting the conversation discards its anchors; provider
files for a discarded task are cleaned up only once it is confirmed terminal.

## Player photo attachments

`kind: "chat_upload"`: player photos uploaded via `POST /api/chats/:chatId/attachments`
(`uploadChatAttachment` — the same decode-bomb guards as the avatar upload, fit inside 1280px,
row-before-file, chat-keyed).

They are **input-only**: never an identity anchor or edit reference, and never in the Gallery.
Unlike scenes they are **hard-deleted** with their message or conversation (`deleteChatUploads`;
`deleteChat` removes them before the FK would SET-NULL them into limbo).

At exchange time ONE batched vision call (`engine/chat-vision.ts`, `visionModelId()`) describes
every photo on the message; the reads persist on the message meta, so regenerate never
re-spends, and reach the narrator as a fenced seen-channel tail block.
