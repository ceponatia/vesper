# The affordance read

This read describes how a body can look and move, using committed state from
[body-state.md](body-state.md) and [wardrobe.md](wardrobe.md). Live character chat uses
the read for [physical guidance](physical-guidance.md) and perception. It does not send
the experimental cue lines to the narrator or write their repeat history.

## Inspector and evaluation

The admin-only Affordances panel shows source inputs, body and garment mechanics,
visible observations, suppression reasons, and the short cue lines selected by the
retired experiment. It recomputes that view on demand without storing anything.
Its cue lines are not a live prompt preview.

The evaluation harness can render the same wording and compare it with a control
prompt. Historical `character_chats.affordance_cues` values are readable for the
Inspector. Existing rollback snapshots can still be read with or without that
field; new snapshots contain active scenario state only. Live chat does not
rewrite the historical column.

## What the adapter answers and what it refuses

The adapter reports what this lane can honestly answer and refuses the rest:
arrangement/wetness/coverage/wind are owned, while **contact, body motion and
contamination are `unavailable`** — so hair-to-skin adhesion is suppressed by the shared
core before its resolver can read an empty contact list as "nothing is touching", and no
impulse event is ever synthesized. Unknown coverage (no wardrobe read at all) fails
closed: the whole hair read goes silent rather than assuming an uncovered head.

**Coverage constrains what moves; perception only says what an eye reaches.** Worn
headwear maps the `hair` location to exposure `hinted` — opaque *or* sheer — because the
wardrobe's per-location coverage is already partial (`coveredFraction` 0.9 for an opaque
cover, precisely because ends and fringe hang out) and an ordinary hat, cap or hood
genuinely leaves some of the location readable. Mapping opaque to `hidden` would have the
two layers contradicting each other and would suppress *every* hair observation under a
hat, including ones coverage does not damp. Genuinely total concealment (a wrapped
headscarf, a hijab) is a finer signal than the per-location boolean, and the wardrobe
input carries it: the resolved hair-occlusion band beside the coverage rows
(`ChatAffordanceWardrobe.hairOcclusion`,
[../contracts/items/README.md](../contracts/items/README.md) §Hair occlusion). At `full`
the read is `hidden` at `coveredFraction` 1, whatever the outermost row's opacity, and
every hair observation is suppressed with `affordance.perception.hidden` — no hair
observation is offered by the preview, and the physical-guidance
coverage fence sees an enclosed head. `partial`, `none` and an absent band leave the
opacity mapping above in force; the gate itself fails closed for an unlisted location
(`unknown`).

## The garment domain

The garment domain uses the same adapter. Its wardrobe
normalization lives in `engine/chat-garment-affordances.ts`: worn garment instances, their
blueprint snapshots' materials, presentation-aware per-part coverage, and the condition
gradient's wetness — integrated forward to the story clock *lazily and without writing
back*, so building a prompt can never dry a garment. It answers three reads —
material-dependent wet surface behavior, effective opacity, and wet cling — and refuses the
rest honestly:

- **`contacts` is omitted entirely**, because no lane records garment *fit* and the ruled
  establishment law only lets a `fitted`/`tight` garment claim body contact from wardrobe
  truth. Wet cling is therefore suppressed by the core with `affordance.input.unavailable`,
  exactly as hair adhesion is.
- **`focus` is omitted**, so the domain's closed default blocks every intimate cue
  (`intimate_gated`); the chat lane has no narrative-focus or consent owner.
- An **unmodelled** wardrobe means the domain is not run at all — unknown coverage, never a
  bare body.

The read also produces the final **effective-coverage read** (opaque/hinted/exposed per body
location, with contributing garment evidence), and that answer is **captured** onto
`ChatGarmentStore.coverage` rather than recomputed by each consumer — so it rides
`pre_exchange_scenario` with the garments it describes and a retake restores both or
neither. See [../contracts/items/visibility.md](../contracts/items/visibility.md) §Effective coverage.
