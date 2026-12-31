# Off-screen life and social commitments

Ordinary Character Chat has no automatic social plan tracker. Invitations, dates,
changes of mind and agreements remain normal dialogue and historical episode context.
The story clock, authored routines, character initiative and explicit Worlds simulation
remain independent.

## Social commitments

The former plan algorithms, extraction fields, state edits, UI, due effects, callback
boosts, hub/initiative prompts and presence exceptions are removed. Historical
`character_chats.plans` JSON and transcripts are preserved; Character Chat neither
reads nor updates that column. Historical automatically extracted commitment facts
remain stored but are excluded before the narrator recall limit, and historical
plan milestones do not drive nudges or callbacks. Ordinary factual and episode
memory continues. Future plans must be designed from a clean slate, grounded in
accepted dialogue, reliable correction and cancellation, explicit relative/weekday
times and validated real gameplay. Restoring obsolete rows or reintroducing their
algorithms is not a replacement. A past episode alone does not establish a current
obligation.

## Off-screen life (whereabouts + the meanwhile pass)

- **`character_chat_state.whereabouts`** (text ≤120, migration 0050): where an AWAY
  member is, as a phrase — written by the archivist presence read's optional `where`
  on away transitions and refreshed by the meanwhile pass; rendered in the ensemble's
  away/salient lines. A **present** member with a non-empty whereabouts "just got
  back" — the tail renders a one-turn came-from license and the post-exchange fold
  clears it. Author-correctable (`ChatStateEdit.whereabouts`).
- **The meanwhile pass** (`engine/chat-meanwhile.ts`): a detached `chat_meanwhile` job
  fired from the skip route when cumulative skipped time since the last pass crosses
  one story day (`armMeanwhilePass`). One archivist-class call over the fenced
  ensemble dossier proposes ≤3 developments; deterministic folds: **facts to every
  involved member's own memory group** (two names = a relationship fact to both —
  members know different things), drive progress notches (reveal/resolve stripped),
  supporting-cast detail/whereabouts accretion, away whereabouts refreshes, and the one-shot
  `pending_meanwhile_note`. Degrades to an ordinary skip; scenario folds are guarded
  (marker CAS + the skip note still standing) so a racing exchange is never clobbered.
