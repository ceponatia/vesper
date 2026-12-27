# D-523 offline comparison

These are independent synthetic language samples, not production chat data.
The original 252-message file, 20 extra withdrawal contrasts and two multi-turn
scenes were frozen before the comparison. Before any inference calls,
independent review found two scope mistakes: the discussion class named a
different activity from the existing host's discussion scope, and the first
scene did not provide a scoped offer in the scripted NPC reply. Preserve the
original files and their digests. A different independent author produced the
separately frozen replacement discussion class and two scenes, with 12 player
turns. Use all 18 replacement discussion records, retain the remaining 234
original standalone records, retain the withdrawal contrasts, and use both
replacement scenes. This gives 284 candidate cases, not the original 296.

The replay test uses the actual existing turn and visible-reply functions.
Candidate words are suggestions with exact source spans; the replay-only
bridge preserves deterministic restrictions in its guarded comparison. It
does not replace the live reader, perform real actions, introduce routine
calls, or open the disabled release gate.

Predictions with status `not_attempted` explicitly mean no candidate
inference has occurred. Do not interpret those placeholders as model results.
The candidate receives only each text and an intent taxonomy, never labels,
case identifiers, other examples, or production content. The execution ledger
and exact request runner are retained in the local ignored evaluation folder.
A successful CI run means the comparison ran, not the candidate is ready.
