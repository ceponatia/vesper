# Wardrobe

What the roster and the player are wearing: the resolve seam every consumer reads, the
garment store the worn lists project from, and the player's own wardrobe. The coverage
vocabulary itself — visibility, computed exposure, and effective
coverage — is owned by [../contracts/items/README.md](../contracts/items/README.md); this page states how
the chat lane holds and changes it.

## The chat wardrobe

The Character sheet equips and removes clothing from the library, either by
item or with a saved outfit preset. A scenario preset can capture the current
equipped item IDs for the primary character of a new conversation. It does not
capture a description as clothing. An explicit empty outfit is distinct from
an outfit that was not captured.

Narration, scene images, and character look images use the same resolved
equipped set. Per-part coverage, opacity, layers, and current presentation
decide what is visible. Removing an outer layer leaves the inner layer in
effect; removing the last covering item exposes only the regions it covered.
Neither dialogue nor a character description can add a garment or override
coverage.

If a clothing item or its coverage cannot be read, the outfit is unknown,
not empty. The scene pipeline does not infer anatomy from a failed read.
Worn items are not replaced with invented substitutes.

## Archivist outfit changes

Typed garment actions act on existing garment handles. A newly described
garment with no corresponding item cannot be equipped by the model. When no
typed operation is available, the archivist can propose changes to existing
worn or authored wardrobe items. A whole outfit change must name an authored
preset and quote a change in the exchange attributable to the wearer.
Unmatched descriptions and restatements leave equipment unchanged.

### Taking clothing off in play

An ordinary take-off leaves the same item on the floor of the current room.
It no longer covers the wearer. It stays there when any character leaves,
and can be picked up when someone is back in that room. Scene images can
include it as a room prop rather than part of an outfit.

An explicit hold, handoff, placement elsewhere, or put-away remains a
distinct action. Editing the wardrobe or switching a saved outfit still
uses the wardrobe, not the floor. If the story has no confirmed current
room, an ordinary take-off cannot place the item and leaves it worn.

Worlds has its own item locations and transfer rules, but its current
player command surface has no take-off action. These rules apply to
Character Chat; Worlds does not use Character Chat as a second inventory.


## The garment store — instances under the projection

The worn
lists above are a **derived projection** of a deeper truth: the chat-wide garment store on
`ChatScenario.garments` (`character_chats.garments` jsonb, migration 0090). Each worn
definition materializes lazily — on the next state write, never on read — into a
**garment instance**: a content-hash-deduplicated blueprint snapshot (sparse part graph
from its category template, rescoped so node coverage equals the definition's coverage
exactly), a locus (`worn`/`held`/`wardrobe`/`scene`/`gone` — a `scene` garment stays at its
snapshotted place name across scene moves), typed **presentation**
(closures, rolls, tucks, displacement; 0 = fastened → 1 = open), and a **condition** state
(fixed-point wetness/cleanliness/crease/wear base vector + per-part regional overrides +
located deposits and damage marks, integrated lazily to story minutes — only wetness moves
autonomously, drying at a material-scaled rate via the shared fixed-point kernel (`@/lib/fixed-point`, a barrel over `@vesper/contracts`)).

- **One dispatcher.** Every mutation is a typed `GarmentOperation` through
  `applyGarmentOperations` (contracts) — transfers, five presentation ops, six condition
  ops — validated against the blueprint's behavior bindings; rejections are stable
  `garment_op.*` diagnostics, never throws. The state route PATCH accepts
  `garmentOperations`; the state-tools sheet queues them per part.
- **One read.** Per-part effective coverage (baseline minus subtraction-only behavior
  deltas, `garment-effective-coverage.ts`) feeds the visibility resolver — the
  same resolution the narrator exposure gate and image prompts consume. Bands (with ±500
  hysteresis) surface in `garmentReadout`; raw fixed point never leaves the server.
- **A deleted library row keeps its band.** An instance snapshots its definition's resolved
  hair-occlusion band at mint time beside its name (`GarmentInstanceState.hairOcclusion`,
  sparse at `none`), and the resolve seam reads that snapshot only when the definition is
  gone — a live definition's band, absent included, always wins, so an editor override
  applies at once while an orphaned hijab still hides hair.
- **An impossible graph is never trusted clothing.** `validateGarmentBlueprint`
  (`contracts/items/garment-blueprint-validation.ts`) owns the structural rules — one root,
  acyclic `part_of` reaching every part, known edge endpoints, registry-valid body locations
  and materials, legal behavior bindings — and its codes (`garment_blueprint.*`) are the only
  vocabulary any boundary uses to report a bad graph. Two boundaries run it. **Materializing**,
  a seed whose blueprint fails is not registered and nothing is minted from it: `syncWornGarments`
  abandons that actor's whole reconcile and returns the store untouched, so a modelled actor
  keeps their prior outfit and an unmodelled one keeps the ids in the worn column until the
  definition is repaired — the same lost-outfit-change shape a withheld id takes, never a
  doffed body. `instantiateGarment` likewise refuses the ad-hoc mint and hands its caller the
  issues, so the `introduce` op drops the garment instead of minting one nothing can read.
  **Reading**, every durable and rollback parse of the store runs
  `validateGarmentStoreBlueprints`: a stored entry that parses but fails is replaced under its
  own key by the marked degraded root, so its instances resolve `reliable: false` and their
  wearer degrades to covered. An entry the SHAPE parse already truncated — a malformed node
  dropped, the rest kept and the blueprint marked `degraded` — is normalized to that same
  root and reported once as `chat_garments.blueprint_degraded`: the parse itself files
  nothing (it is handed no sink), and its surviving nodes still carry coverage that every
  consumer reading the blueprint without checking `reliable` would enumerate. An entry that
  is ALREADY that canonical root passes silently, so a corruption is reported once rather
  than on every load. One entry degrades alone — siblings, `instances` and `seeded`
  are untouched, a store with nothing to replace comes back unchanged, and a damaged entry
  files ONE diagnostic rather than one per broken rule. That repair is DURABLE, not
  per-read: the load hands the degraded store to the exchange, which persists it, and an
  already-worn instance keeps the sentinel until it is doffed — so the wearer stays
  conservatively covered and heals on the next outfit change rather than at the next load.
  The graphs that can be invalid in practice are an item definition whose `coverage` names a
  body location outside the registry (it lands on the blueprint's root at mint time) and a
  stored snapshot damaged or written by an older shape; category templates are code-owned, so
  one failing is a programmer error rather than a degraded read. A registry-KNOWN id that is
  not coverage-relevant — the intimate and feature sub-trees, which are contact loci rather
  than garment slots — is not damage: materialization drops it exactly as every other coverage
  consumer does ([../contracts/items/visibility.md](../contracts/items/visibility.md)), which changes no exposure and
  keeps the gate reserved for graphs that cannot be true.
- **Rollback for free.** The store rides the `pre_exchange_scenario` blob, so retakes
  restore blueprints, loci, presentation, and gradients byte-identically (int-tested) — and
  the anchor is a durable read like any other, so a damaged historical snapshot degrades on
  the way back in rather than undressing the wearer a retake restores.
- **Extraction and ownership.** A typed operation addresses an existing item
  instance. Only one equipment route applies to an actor in an exchange.
  Unknown handles are rejected, and a rejected operation leaves state unchanged.
  Per-exchange traces surface in the admin inspector.
- **Narration** (behind `CHAT_GARMENT_CUES`, default off): an authoritative per-actor
  digest (placement + structural presentation, bands
  only) plus at most two ranked, perception-gated garment cues with repeat-key
  gating; the cue/band memory lives at `ChatGarmentStore.cues` so it rides the same
  rollback anchor as the store. The `chat_look` refresh triggers on a pre/post
  garment fingerprint comparison (worn set, structural bands, wet-and-above,
  deposit/damage presence) regardless of the flag.

## The player's wardrobe

The **player** has one too — "she pulls your shirt over
your head" is a state change, not just prose. It lives on `character_chats.player_state`
(a `ChatPlayerState` jsonb: `personaId`, `wornItemIds`, `seeded`, `outfitPresetId`,
`overlay`) rather than `character_chat_state`, because there is one player and many roster
characters. That placement also puts it inside the `pre_exchange_scenario` rollback
snapshot for free, so "another take" cannot leave the player undressed by a discarded beat.

- Coverage comes from the equipped set. Before setup, the character chat reads
  the selected persona's authored default outfit. An explicit empty equipped
  outfit is known, while missing data is not. Narrated clothing does not change
  either result.
- The continuity pass proposes player clothing changes once for the whole chat.
  It resolves additions and removals against the persona's wardrobe, and can
  switch to an authored outfit if the exchange confirms the player changed.
- **Switching persona resets the wardrobe** (`seeded: false`) — the worn list described the
  person who was wearing it.
