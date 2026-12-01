# Scene images

The character-chat scene lane. The render pipeline is shared with avatars and portraits; the
chat lane feeds it via `buildCharacterSceneContext` + `queueChatScene`
(`images/character-scene.ts`) and runs as a `scene_image` job.

Framing, camera and staging are [scene-framing.md](scene-framing.md); how each person is
described is [scene-subjects.md](scene-subjects.md). The lane's player-facing triggers,
cooldowns and lifecycle are [../../character-chat/images.md](../../character-chat/images.md).

## Trigger and cast

A scene renders every N turns (`SceneGenState.interval`, 0 = off), on a milestone or strong
reaction when the chat's `sceneAuto` is `"milestones"`, or manually.

**The cast is the roster filtered to `presence: "present"`** (`queueChatScene`). Presence is
the only location-like state chat tracks, so "in the same room" and "present" are the same
claim, and an away member is offstage and never drawn into the shot. Everyone present gets
their own identity reference — their own `chat_look` when the chat has minted one, else the
identity-pack service's canonical-portrait candidate — ordered **people before the place**, so
a short reference capacity drops the setting rather than a character.

A selfie stays single-subject whoever else is in the room, and a cast with nobody present falls
back to the scene's subject (the primary on a normal scene) rather than rendering an empty room. **Two present characters
sharing a name degrade to the first** (a `chat_scene` warn): names are not unique and every
downstream binding is by name, so the pair collapses into one and the cast clause never fires.
The Image Lab refuses this outright; a player-facing render draws one person rather than none.
A 1-on-1 chat is a roster of one.

**The compiled cast IS the intended cast — the same people, once each — or the render refuses.**
`renderResolvedScene` compares the two lists once, before anything is reserved: the people it was
asked to draw (the character references naming a library entity, one per cast member whether or
not an anchor image was found for them) against the committed cuts it was handed. The comparison
is symmetric, and a disagreement of any shape fails the row with
`images.scene_render.cast_mismatch` (error) with no provider called — the same reserve-and-fail
shape as an identity-pack refusal. One code and one refusal, because it is one invariant with one
repair; the message and the diagnostic's context name each side separately, as `missing`, `extra`
and `duplicated`:

- **a member with no cut** — the prompt cannot mention them, the digest is a person short, the
  asserted `operation.subjectCount` is short with it, and their identity reference travels anyway;
- **a cut no reference draws** — the mirror fault: an extra body in the picture, an inflated
  subject count, and an identity lock the payload carries no face for;
- **two cuts for one person** — an extra body again, counted twice, with the fold free to keep
  whichever copy sorted first.

There is no per-member fallback to reach for and no honest way to drop a surplus cut: the
committed cut is the only description of a person a scene render has. A member can lose their cut
several ways — no `chat_participants` row, a cut keyed to somebody else, a resolved plan that
draws nobody by their name — and each is reported where it happens; this check is what stops any
of them from becoming a quietly different picture. Past it, the subject count, the world digest's
subjects and the identity references bound to them describe one cast by construction rather than
by three lists happening to agree.

## Step 1 — the scene composer

`sceneComposerModelId(chatComposerModel?)` is the composer's own `MODEL_DEFAULTS.sceneComposer`
seam, pinned to a snapshot and asked with reasoning off — a call configuration the composer A/B
measured rather than a slug anyone picked. It is backed by a curated list
(`lib/composer-models.ts`) with one retry on `composerFallbackModelId(primary)` when the primary
degrades, and the deterministic heuristic as the terminal fallback (`generateChecked`).

Its candidate subject pool is the **conversation's roster**; the scene and place come from the
chat's scene memory, never from prose. Each present character arrives with:

- a **species phrase** — the label only, for non-human casts, via `speciesLabelPhrase`, surfaced
  in both the composer line and the render's textual character detail (the authored generic
  `appearance` is not sent to image models);
- activity and posture; and
- an **occlusion-filtered** wardrobe (`resolveWardrobeVisibility`, the same rule as avatars:
  hidden layers omitted entirely, sheer-covered items at most a vague hint, coverage-less items
  kept), with visible garments phrased by description + appearance like the avatar. There is
  **no waist-up filter** here, so below-the-waist clothing reaches full-body scene shots.

The scene job reads the shared garment store and participant state together at admission. Its
shot planner receives the resolved wardrobe, distinguishing confirmed empty from unavailable.
Recent narration can suggest the shot but is not clothing authority: a proposed action that
describes an unsupported worn garment is omitted. Holding a garment or placing it in the room
does not make it worn. The composer also gets the scene setting and time of day from scene memory
and the **last 2 exchanges' narration** as budgeted excerpts, newest largest.

It designates ONE focal character from the pool — or none, since an empty room composes a
**location-only POV shot**, a legitimate output rather than an error — plus which other roster
members are in frame.

**Feeling is shown, never labelled.** `pose` carries the focal character's visible expression —
what a photograph would actually catch: "a small smile playing at her lips", "one brow raised" —
and it is the only field that states one. `mood` is atmosphere, the air of the place and the
moment — "quiet late-night warmth", "tense fluorescent stillness" — and never an emotion word
for the character. They are claims about different things, so a described pose does not displace
the air around it: the lowering states the atmosphere beside a pose and on a location-only shot
alike, and withholds it only where the setting or lighting text already says the same thing
([scene-framing.md](scene-framing.md) §The atmosphere).

The output is clamped server-side by `resolveScenePlan`: a focal name not in the roster is
replaced (`images.scene_composer.focal_clamped`), invented "others" are dropped
(`images.scene_composer.absent_character_dropped`), and every character's outfit phrase is
forced from wardrobe state, because prose lies. **Membership is the roster's, not the
composer's**: `resolveScenePlan` backfills any present character the composer omitted from
`others` (`images.scene_composer.present_character_added`, info). The composer picks the focal
and what each person is doing, never who exists — the render sends that person's reference
regardless, and a plan missing them asserts a person count contradicting its own reference
list.

### Which model plans the shot is selectable per conversation

`SCENE_COMPOSER_MODELS` (`lib/composer-models.ts`) is the curated set. An id earns its place by
being run through `scripts/eval/scene-images/composer-model-ab.ts`, the self-grading A/B that
asks every candidate the real question and grades its answer through this same
`resolveScenePlan`.

An admin picks one per chat from the conversation menu (`SceneComposerSelect` →
`GET`/`PATCH /api/admin/self/scene-composer/:chatId` → `character_chats.scene_composer_model`,
`""` ⇒ the curated default); the value is read by `loadChatComposerModel` and threaded
`queueChatScene` → `renderCharacterSceneImage` → `composeSceneSpec`.

It sits **outside** the scenario blob on purpose — it is operational configuration, so "another
take" never reverts it — the same placement as `agentReasoningProfile`, and the opposite of
`sceneModel`, which picks the IMAGE model that paints the shot rather than the text model that
plans it. The resolver is strict (an uncurated id coerces to the default with a warning, since
this value reaches OpenRouter on the deployment's key), and `composerFallbackModelId` guarantees
the ladder's two rungs are never the same model.

## Step 2 — the render

The selected Scene profile chooses the endpoint through the image model registry
([../providers/README.md](../providers/README.md)).

Each present character anchors on their own identity reference: their fresh `chat_look` when
the chat has minted one, else the identity-pack service's candidate for their canonical
portrait ([../identity-packs.md](../identity-packs.md)). A blocked pack **refuses the whole
scene** rather than substituting another image, and a member with no portrait at all is
described textually.

**A matching reference view rides behind the anchors.** When the resolved camera names a shot the
character's reference sheet has a view for — a back, a side, a full length — that view enters the
list as an optional identity reference for its member, after every anchor and before the place
([reference-views.md](reference-views.md) §Selection). It is never load-bearing: no matching
rule, no built view, an unreviewed or stale one, or no capacity all leave the render exactly
front-anchored. A three-quarter shot has no matching angle and always falls through to the front
anchor.

**Two reference modes** (`SceneGenState.referenceMode`): **single** (default) sends ONE anchor;
**multi** feeds every member's anchor in roster order up to the model's reference cap to the
multi-reference rung, identity-locking each. Either way the other or overflow characters are
described from their own cut — the digest's facts, their wardrobe and coverage, and their
resolved action.

**Manual pose guides.** In a solo Character Chat, **Scene Images → Add pose** uploads
or reuses a private image. Pick a current, approved Front reference (Clothed by default,
Unclothed only when explicitly selected and eligible). On Generate, the selected
profile must support both references, and both must be available to the owner. The pose
controls posture and viewpoint; the front view controls likeness and proportions.
The live scene still determines the wardrobe, props, activity, and setting. An explicit
pose request never falls back to a single image or to another front view. Pose uploads
are also selectable under Image Generator's existing Uploads list.

The prompt every rung sends is a **compiled prompt program** — the lane's only prompt path
([../character-prompts.md](../character-prompts.md)). The cast's committed cuts fold into one
multi-subject world digest, the operation contract states the job and how many people are in it,
and the bound endpoint's dialect words the result. The compiled positive text is both the row's
stored `prompt` and the intent's; the compiled exclusions ride the normalized
`controls.negativePrompt`, so they reach a provider only through the version's own probed field.

**The prompt budget belongs to the compile, and comes from the model.** Each rung compiles its
own prompt program, budgeted from the resolved model's declared prompt binding rather than a
fixed ceiling, and the fitter protects the mandatory floor: a squeeze trims optional detail, and
a rung that cannot express a required fact refuses before provider spend rather than sending a
prompt Vesper already knows is incomplete ([../prompt-programs.md](../prompt-programs.md)).

Two consequences are specific to a cast:

- **Reference labels come from the program's own reference plan, and the rung sends that plan.**
  Each rung offers its program the lane's list — people before the place, cut to the model's
  capacity — and sends exactly the list the program planned, in the program's order, so a
  numbered slot names the image the payload carries at that position by construction rather
  than by two lists happening to agree. Planning that would move a slot a numbering dialect
  names **refuses** (`image_prompt_program.references_renumbered`) rather than ship a plausible
  picture of the wrong composition — and each identity reference names the cast member it
  depicts, so an ensemble binds each face to its own person.
- **The person count is asserted from the committed cast**, through the operation contract's
  subject count: the claim that arms the single-subject guard on a solo shot and tells the
  anatomy guards how many bodies to defend on an ensemble one.

The worn-clothing facts and coverage come from each member's committed cut, not from the anchor
image, the default outfit, or old narration. A held garment is a current action, a loose one is
setting, and garments moved to storage are not included. Reference clothing never provides
the current outfit. When the live wardrobe is known, it takes precedence, including when
nothing is equipped. An unavailable wardrobe is unspecified, not empty. Ordinary scenes do
not use a bare view as a substitute for missing clothing or missing identity.

A scene uses each reference for the features that its role and the endpoint can carry,
not to recover the reference's pose, framing, or background. It removes redundant, optional
appearance facts only for the same subject when the attached image demonstrably shows
the current appearance and the endpoint's prompt supports that lock. A subject without a
usable current reference retains the existing eligible text. Existing reveal and reference
rules still apply, and the model's prompt budget cannot remove the mandatory floor.

`scripts/image-reference-numbering.test.ts` fails the build if any module under
`server/images` authors a reference-slot label of its own (the census is empty and may never
grow), or if a `prompts-scene-*` module other than the composer's contract and the plan
resolver appears in that folder or is imported there.

## The attempt ladder

`renderSceneImage` builds a `SceneVisualReference[]` (the featured characters + location, with
each available avatar's image + the location image + provenance attached) plus a
`referenceBuffers` map (`imageId` → bytes), resolves the chat's stored pick through
`resolveImageProfileForTask("scene", …)`, and `routeSceneAttempts` orders **that one model's**
degradation ladder. Both edit rungs run the same model — the chat's pick — since the ladder is
one model's degradation path, not a hop between models.

The rung ids name reference tiers, not vendors:

1. **`multi_edit`** — multi-reference edit, mode `multi`, when ≥2 usable reference images exist
   *and the model accepts ≥2*.
2. **`edit`** — single-reference edit, when ≥1 anchor image exists.
3. **`generate`** — the bare-prompt rung, which runs **only when no reference image exists at
   all** (owner ruling 2026-07-29: it cannot honor a reference, so an edit failure fails the row
   visibly instead of silently painting a different-looking person).
4. **demo monogram.**

The caller's `mode` (`single` | `multi`) only prepends the multi rung; it never blocks a render —
`multi` degrades to the single-edit rung when fewer than two references are available, or the
model only takes one.

**Each rung compiles its own program**, because the rungs are genuinely different renders of one
scene: the multi-reference rung composes N faces, the single-reference rung edits one, and the
bare rung describes everybody from text with no reference at all. Each states its own reference
claims and its own operation kind — `instruction_edit` on the edit rungs,
`text_to_image_description` on the bare one — so an anchor-less render never carries an identity
lock, and each shape resolves its own binding row. `allowIntimate` rides the image refs'
`allowForIntimate`; for multi, every featured character ref must clear it. It decides two things
per rung: whether a staged arrangement travels, and whether the cast's exposed intimate anatomy
is stated ([scene-subjects.md](scene-subjects.md) §Subject body reveal). A cast member whose
apparent age is not a resolved adult clears it for every rung of the render
([scene-framing.md](scene-framing.md) §Staging takes the intimate route).

Programs are pure and cheap, so the whole chain is compiled **before anything is reserved**, and
a non-demo rung that cannot produce one is **dropped from the chain** — whether its program
refused, its model and job shape resolved no active binding, or it was reached with no committed
cast cut. A rung that cannot be described honestly is a rung that cannot run, and handing off to
the next one is what the ladder is for, so a drop costs the render nothing until the drops run
out. `images.scene_render.rungs_dropped` (warn) names which rungs left the chain. A cast that is
not the render's own is the one condition that takes the whole ladder rather than a rung: every
rung would compile the same wrong cast, so none of them compiles at all and the row fails on the
cast-integrity refusal above. The `demo` rung is untouched by any of this: it paints a monogram
and reads no prompt.

**An empty chain is a visible refusal.** An edit-only model with no usable reference routes no
rungs at all, and a chain whose every rung was dropped leaves none; either way the render fails
with `images.scene_render.no_attempt` and reserves nothing, rather than rendering from somewhere
else. Such a row stores an **empty** `prompt`: no rung would have sent one, and recording a
prompt nothing was going to ask for is the one thing a failed render must not do.

The executor walks the chain with a **reason-keyed retry** over `classifyImageFailure`
([README.md](README.md) §Failure classification): a transient failure retries once on the same
rung unless submission is unconfirmed. A content rejection or billing failure can move the
chain to the next rung without repeating the same request.

**The row describes the rung that is running.** The row is reserved against the primary rung and
names it in `meta.renderAttempt`. Before a fallback rung runs, the row's prompt, model, identity
references, reference views and program meta are rewritten to that rung, `meta.renderAttempt`
names it, and any paid-output ids a previous rung recorded before its download are dropped: that
rung did not fail undelivered, since an undelivered failure stops the ladder, so its output is
gone. The write lands only while the row is still `pending`. Each rung records its paid output's
ids through its own recorder, naming the rung, and the record lands only while the row still
names that rung ([../asset-registry.md](../asset-registry.md) §The sweep), so a slow record from a
rung the ladder moved past never overwrites the running rung's. A process that dies during a
fallback rung's download therefore leaves a row whose recovery offer and provenance both name
that rung.

**Provider work that may still deliver stops the ladder.** When Replicate explicitly reports
that a prediction POST may have been accepted, the executor stops before a same-rung retry or a
reduced-reference fallback and logs `images.scene_render.submit_unconfirmed`. The failed asset
sets `meta.sceneSubmissionUnconfirmed`, so the selfie caller keeps the failed row and skips its
separate automatic retry. Definite pre-submit failures and confirmed provider failures continue
through the usual failure rules.

Civitai stops the ladder on `civitai_submit_unconfirmed` or a workflow ID paired with
`retry=reconcile`, including a poll deadline on a submitted workflow. A 409 with
`retry=reconcile` and no workflow ID can fall through to the next rung. A confirmed failed
prediction with only a workflow ID also follows the usual failure rules. The warning
`images.scene_render.paid_attempt_stop` names the stopping rung and any known provider workflow
ID. The failed row's provenance describes that rung.

Every downgrade logs `images.scene_render.provider_fallback` (info, `{from,to,reason}`,
including the upstream error message); a chain where every rung failed transiently logs
`images.scene_render.service_outage` (warn). A chain where every rung failed marks the row
`failed` with the upstream cause — with a reference present there is deliberately no
text-to-image rung to degrade to.

A render failure's cause must not black-hole, so rather than relying on a caller to thread a
`DiagnosticSink`, `renderResolvedScene` tees the diagnostics into a `DiagnosticCollector` and
**drains it to the server log** (`logDiagnostics`, `images.scene_render` scope) on every render,
staying quiet on the success path. The chat look and place mints drain the same way
(`images.chat_look` / `images.chat_place`), since their production caller is a detached job with
no sink.

Failures mark the job and image row `failed` with the error; the conversation is never blocked
by image work.

## The scene model pick

The scene strip's per-chat model pick (`character_chat_state.scene_model`, owner request
2026-07-11) is a registry model **id**, filtered to `canEdit` and reference-only (owner ruling
2026-07-29), because a scene without the avatar reference defeats the point of a scene image.
The pick threads chat state → `queueChatScene`'s job payload → the render, so a scene renders on
the model the conversation chose at queue time; an id that no longer resolves degrades to the
scene default.

## Chat keying and the transcript

Every chat scene row carries `images.chat_id` (FK, **SET NULL on chat delete** — the asset
survives in the Gallery) and `anchor_message_id` (plain text, no FK — the assistant line the
scene illustrates, captured at **queue time**: the newest assistant line for a manual render,
the exchange's own reply for an auto render). A dangling anchor — a deleted or snipped message —
degrades to strip-only, never an error.

`GET /api/chats/:id/scene` lists **only** the conversation's own rows: sibling chats with the
same character never leak in, and un-chat-keyed rows surface solely in the Gallery. Each entry
carries its generation `prompt` for the dev-only lightbox prompt panel. The listing is
DB-backed, so an in-flight render survives page refreshes and resurfaces there when it
completes; the conversation page polls while a `chat_scene_image` job is live or a pending row
exists ([../../ui/conversation.md](../../ui/conversation.md) §Scene images), and ready anchored
scenes render inline in the transcript under their message.

An auto render at a big moment queues through the shared `queueChatScene`, deduped to one live
render per chat, fire-and-forget: a failed queue log-warns and the settled reply is never
touched. A scene keeps its queue-time anchor, so a reply later replaced by "another take" leaves
the moment illustrating the superseded beat.

Deleting a conversation scrubs **prompts per chat** for chat-keyed rows (sibling conversations
keep theirs); legacy null-`chatId` rows keep the character-wide scrub.

## Scene references

At render, the scene records what it features — the focal and other in-frame characters resolved
to their library `characterId`, the active location, and the identity anchor's avatar with
provenance — as **one row per reference** in the `image_references` table
(`recordImageReferences`), the authoritative, queryable record
([../../database/README.md](../../database/README.md)).

Columns: `kind` (`character` / `location`, with `style` / `pose` / `layout` reserved for
multi-reference providers), `entity_id` (library id; null for non-entity roles), `role`,
`source` (`generated` / `uploaded` / `composite` / `entity`; null = unknown), `image_id` (the
asset actually fed to a provider; null when textual-only), and `name`. FK-cascade on the scene
image, so every delete path drops the rows automatically.

The table supersedes `images.meta.references`. The contract split is `SceneVisualReference` (the
render-input superset) versus `SceneReference` (the Gallery DTO the table projects to). It is
**forward-only**: a scene rendered before the table existed carries no reference rows.

## The Gallery hub

`/gallery` · `GET /api/gallery` ([../../ui/README.md](../../ui/README.md)) is tabbed by
`images.kind`:

- **`?tab=scenes`** (default) lists every owner's **ready** character-chat scene in one
  keyset-ordered query (`entityKind:"character"` — owner-scoped LEFT JOIN to the character, so a
  deleted character's scenes still list, with no character id or name (the row lists; nothing
  links), rather than dropping out; chat-keyed via `chat_id`, which deleting the conversation
  SET-NULLs, so the asset stays with its prompt scrubbed);
- **`?tab=portraits`** lists `portrait_variant` rows LEFT-joined to their character the same way —
  a deleted character's portraits survive the same way, with no character id or name; and
- **`?tab=entity`** lists `entity` art with the source location or item name resolved.

The scenes tab carries each row's `meta` — the only tab whose rows record a shot — so the
lightbox's admin-only panel can name the camera, the staging and the reference views the render
sent ([../../ui/conventions.md](../../ui/conventions.md) §Image lightbox).

Every tab pages by the **keyset cursor** `?cursor=<createdAtMs>_<id>` plus `?limit` (default
100, cap 500; a garbage cursor degrades to page 1) with a client-side "Load more" button, and
carries the **`favorite`** flag (`images.favorite`; `PATCH /api/gallery/:id {favorite}` toggles
it, an optimistic heart on the tiles, a Favorites filter chip narrowing every tab). Scenes group
client-side by view mode — character or timeline — and filter by avatar chip, whose `character`
refs are sourced server-side from `image_references`, not `meta`.

Deletion — the hover ✕, the **Select**-mode multi-delete, and the filter-scoped **Delete all** —
runs `DELETE /api/gallery/:id` / `POST /api/gallery/delete {ids}` → `deleteOwnedImage(s)`,
guarded to the gallery's kinds (`GALLERY_IMAGE_KINDS`: scene · portrait_variant · entity, never
avatars, chat uploads, or look/place anchors). `clearEntityImagePointers` then nulls any soft
pointer at the deleted ids (a character's `avatar_image_id`, a location's or item's `image_id`)
so nothing dangles. Every gallery view *and* the conversation page's scene strip derive live
from the `images` table — there is no cached image id — so the image leaves every view at once.
