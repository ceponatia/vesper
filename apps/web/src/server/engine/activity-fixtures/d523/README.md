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

## Approved candidate run

The offline sequence used one GPT-6 Luna request per case through OpenRouter,
restricted to the Azure zero-retention endpoint (no data collection, no
provider fallback, no tools, reasoning off). Public endpoint revision at
execution: `openai/gpt-6-luna-20260922`; returned model slug
`openai/gpt-6-luna`, provider Azure for all 284 responses. The actual
request/attempt runner was frozen at SHA-256
`77b80804c85b939dab68f8bd7b3f4669e7e1c0133f1a45f623c1d0a7cc0d51c2`.
All 284 attempted once; no retries or additional inference calls.
Returned token counts: 78,429 input, 4,317 completion, zero reasoning,
max per request 299 input and 33 completion (limits 1,536 and 128).
Returned charge total: $0.0100014; conservative all-in reservation
$0.0799744. No missing usage records. 268 responses passed initial
shape/exact-phrase validation; 6 ended without a normal stop reason and
10 contained malformed or non-unique/unattributable spans. All 16 failures
are explicit abstentions. Unchanged parser checks in the replay can reject
additional spans. API wall time p50 919 ms, p95 1,448 ms, measured from one
concurrent offline run, not player-visible latency or production performance.

The data below measure recognition and replay, not game readiness.
The gate remains disabled. A model can propose source evidence but cannot
decide an action or grant authority; unchanged scope and visible-reply
checks remain in charge. The test bridge's guarded result is not a
shipped semantic reader. The engine also retains some deterministic answer
checks, so better recognition alone cannot establish conversational success.
