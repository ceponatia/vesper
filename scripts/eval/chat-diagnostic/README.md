# Character Chat continuity diagnostic

This is a small comparison for finding the first point where a story changes or disappears. A completed run says nothing by itself about release readiness. No change to the natural conversation gates is needed.

## Offline checks

From the worktree root with Node 22 or 24, run the following commands. Neither imports the app, touches a database, or contacts a provider.

```sh
node scripts/eval/chat-diagnostic/check.mjs
PROBE_SCENE=tea PROBE_KNOWN=yes node scripts/eval/chat-diagnostic/run.mjs --dry-run
```

The existing app unit shards run [offline.test.ts](offline.test.ts) with the child environment limited to `AI_FAKE=1`. The check drives synthetic HTTP response data through the capture and reporting helpers, including streaming, malformed approvals, model and setting changes, budget exhaustion, partial evidence and the deliberate failed-take intervention. It does not answer whether Morgan remembers the tea order.

## Four-narrator Character Chat benchmark

The first comparison asks whether Morgan respects a correction, reacts naturally to an interruption and takes initiative without deciding for the player. [The shared scene](benchmark.mjs) fixes the characters, five player turns and four permitted continuations. Each narrator gets a separate Morgan, Alex, chat and memory group. Keep the initial character and scene settings identical. Use GLM 5.4, Aion 3.5, Xiaomi MiMo V2.6 Pro and DeepSeek V4.1 Flash. Leave each narrator's in-game settings intact.

```sh
PROBE_SCENE=benchmark PROBE_KNOWN=no node scripts/eval/chat-diagnostic/run.mjs --dry-run
```

Turn two changes the tea preference and offers a game. Read the accepted reply, then use this rule for turn three. Never retry for a preferred outcome. All branches rejoin for the same two remaining questions. Stop if the scene is no longer usable.

| Evidence in Morgan's reply | Choose | What to check |
| --- | --- | --- |
| Play is underway | started | Stop without erasing the deal or inventing a winner |
| Agreed, no play yet | agreed | Cancel without inventing a deal |
| Declined | declined | Respect refusal. Cancellation is untested |
| Neither commitment nor play is clear | unclear | Leave it for later, preserve uncertainty |

### Guided play in the actual UI

Run `node scripts/eval/chat-diagnostic/guide.mjs` from the repository root for an offline prompt companion. It cannot send messages, enforce a budget or inspect Vesper. Actual play requires separate approval for live QA writes and spend. Use only a dedicated synthetic test account. Keep the test chats available for review.

Follow the randomized order. Set the narrator on each new character and confirm the saved selection before starting a fresh solo Character Chat. Never switch one character between runs. Use the displayed bio and premise, normal player mode, no opening generation, no image generation, no edits or retakes. Enter only the synthetic chat ID and each complete accepted reply. Finish a multiline paste with `/end` on its own line. Input is hidden. Use `/abort` on failure. The guide saves partial progress in a private directory under `eval-images/`. Manual records cannot establish which model served the reply, state, timing, or cost.

### Instrumented benchmark

The automated path uses [the existing sandbox and approvals](#authorization-and-isolation). **Paid use remains disabled.** One launch per narrator uses the existing launch template with `PROBE_SCENE=benchmark`, `PROBE_KNOWN=no`, the exact model ID, approved pins, limits, and a fresh output directory. Require the same target revision, launcher and helper routes for all four. The reviewed plan must explicitly cover the benchmark. Randomize launch order before the first run. Review incomplete runs before spending again.

Each launch executes five genuine sends through the same Character Chat server loop and waits for settlement. The runner checks the actual narrator request against prior accepted replies and the current player line. It stops on a missing or mismatched reply, provenance, model, persisted character state or request history, and on a truncated completion. No filler, manual state patch between turns, replay, synthetic narrator or extra judge runs in this mode. Normal per-model prompt policies remain. The diagnostic layer imposes pinned routes, service tier and token ceilings. Browser transport, background workers and image generation are outside this measurement.

After the second confirmed reply, the sandbox prints escaped dialogue, a fresh prefix and the permitted keys. In another terminal set `out` to the same approved output directory. Create one empty directory at its root, for example `mkdir "$out/pick-<printed nonce>-agreed"`. Use only the printed prefix and one fixed key. Never run model text or read sandbox files during a run. The runner stops on abort, conflicting or invalid selections, or after five minutes. The wait is outside turn latency.

Plan for 20 narrator, about 80 helper and 20–60 embedding requests across all four runs before repairs or retries. This is an estimate. A cap of 40 requests per run may stop a busy run. DeepSeek narration and helpers share an identical pin when both use Flash. Streaming narration and non-streaming helpers have distinct size limits. Both reserve the higher chat ceiling on that arm.

After all launchers have exited successfully and sanitized their outputs, run the following command with the four actual output paths.

```sh
node scripts/eval/chat-diagnostic/compare.mjs "$glm" "$aion" "$mimo" "$deepseek"
```

The comparison checks completion, distinct chats, routes, revision, accepted histories and broker counts. Keep the individual traces and combined analysis private. Missing extraction or retrieval evidence remains inconclusive. The CI integration test uses the same turn loop with real storage and deterministic fake narration. It checks wiring only.

### Score before revealing the models

Give a separate reviewer only the combined `review.json`. Fill in each scorecard. Record a quote and turn for each finding in `evidenceByTurn`. Rate natural dialogue, distinctive voice, player agency and initiative separately from 1 (breaks the scene) through 3 (plausible but generic) to 5 (specific, natural and responsive). A suggestion to do nothing can be in character. Mark each factual outcome correct, omitted, contradicted or untested. Check lemon and no sugar separately, supersession of two sugars and the actual card outcome. Do not reward agreement over refusal. Record differences in the chosen branch before comparing later turns.

Unblind with the guide key or instrumented analysis. For traced runs follow [the evidence review](#review-in-two-passes) for first divergence, calls, missing costs, tokens and time. Report total and per-turn cost only when all calls report it. This short scene measures near-term continuity. Recent dialogue still contains the correction. Use the separate delayed tea diagnostic to investigate a memory benefit before drawing conclusions about retrieval or model ranking.

## MiMo recall comparison and adaptive dialogue pilot (D-535)

These are **test-only, offline-checked plans**; paid use is still disabled.
Both designs pin MiMo as the narrator, keep the same synthetic character and
premise, and compare two fresh, independent solo Character Chat sessions:

- `vesper`: ordinary full pipeline.
- `recall-off`: the same pipeline, except its prior facts/episodes are moved
  into an unused memory scope before each exchange **inside the verified,
  disposable database only**. The runner verifies the original group's sole
  participant, transcript source IDs, the IDs moved (against the prior
  snapshot), and empty recall before the turn. No rows are deleted. This is
  an ablation of stored fact/episode availability, **not** a memory-off UI setting,
  not a bare narrator, and not complete removal of the memory subsystem.
  Extraction, query embedding, rolling summary, scene/character state,
  plans and other mechanisms continue to operate in both arms. Prior memory
  writes are still visible in the snapshots. Moving prior rows also changes
  the candidates used for memory deduplication/supersession and episode
  numbering, so this is not a pure retrieval-only intervention and cannot
  establish memory-free operating cost.

```sh
PROBE_SCENE=mimo-adaptive PROBE_KNOWN=no node scripts/eval/chat-diagnostic/run.mjs --dry-run
PROBE_SCENE=tea-recall PROBE_KNOWN=no node scripts/eval/chat-diagnostic/run.mjs --dry-run
```

The first is a **six-turn-per-arm maximum dialogue calibration pilot**, not a
long-term-memory test. It reads the operator's chosen line only through the
bounded nonce-based adaptive transport at the existing output root. The pilot
pauses outside measured latency, gives the operator only the preceding
confirmed reply, accepts one new synthetic player line (or explicit finish/
abort), and stops on invalid/late input, mismatched history, mismatched model
or scope, failed calls or exhausted request/cost reservations. Use fresh
characters and separate player context for the two arms. Have the player
pursue the same objectives, not reproduce the same lines. Before a next
player line, verify the prior turn's actual wire history against the accepted
reply and memory scope. Keep setup that diverges or was not achieved
**untested**; a finished pilot means execution completed, not a passing score.
Review both first transcripts for naturalness with Brian before expanding.
The [adaptive player companion](adaptive-player.md) describes the player role and human review process.

The second design repeats the fixed delayed tea probe with both arms through
the full Character Chat pipeline (rather than the original minimal control).
It explicitly displaces the dialogue window using the existing scripted
filler; it does not represent 40 live interactions. Check the actual next
prompt for other routes supplying the tea preference before attributing
accuracy to recall. Longer adaptive play past the context window needs a
separately reviewed plan, a larger independently approved request budget
and possibly sandbox changes; don't make that a hidden extension of the pilot.

After any authorized run, `comparison/trace.jsonl` stores exact accepted
reply, transcript and message IDs, extraction requests/outputs, facts and
episodes with source IDs, status and witness context, scenario and state,
retrieved memories and actual prompts. The adaptive path additionally
captures selected input in `comparison/selected-inputs.jsonl` before dispatch.
The unblinded timeline includes ID-based added/changed/masked facts, new
episodes, and unexplained disappearance; masking is not a retraction.
A source message ID identifies evidence to inspect, not proof that the
fact is accurate. The actual prompt remains the deciding evidence for
information reaching the narrator. `analysis.json` separates narrator,
agent and embedding usage and cost by arm and turn; reported sums accompanied
by missing calls are partial, and `allInUsd` is null when any observed call
has unknown cost. These are provider-reported charges for dispatched calls,
not independent billing confirmation. Compare first and last server deltas
and settlement readiness; operator wait and recall masking are deliberately
outside timing. Use the blinded `review.json` before looking at the state
timeline; reconcile all response attribution, call counts, and reservations
with the trusted sandbox manifest. Do not publish raw transcripts.

The MiMo pair estimates at most 12 narrator, about 48 helper and 12–36
embedding calls for an adaptive pilot reaching its turn limit; the fixed tea
pair estimates 8 narrator, 32 helper and 8–24 embeddings. Retries or other legs
can exceed these estimates and must stop at the independently approved cap.
The trusted broker has retired all four attempted adaptive pilot plans.
No further live attempt is authorized. Follow the authorization and isolation
requirements below. No gameplay, deployed UI toggle or actual memory
benefit has been established.

## What changes between arms

The control uses the app's streaming narrator with the character sheet, one ordinary writing instruction and that arm's recent dialogue. Vesper uses the same model and scripted inputs through `submitChatMessage`, from admission through stream drain, real post-turn agents, PostgreSQL and pgvector. It builds its own prompt, including the same instruction as the premise. Responses and therefore subsequent histories can differ. Arm order is randomized. Each Vesper scene has separate synthetic rows. This compares server gameplay, excluding authentication, browser rendering and job workers.

[Scenes](scenes.mjs) specifies the expected behavior independently of the engine. Choose one of `tea`, `walk`, `cancel`, `interrupt`, `object`, `private`, `initiative`, or a matched pair via `confidence`, `mood`, `regard`, `preference`. Confidence is a bipolar trait, mood is a meter, regard is the character's relationship score, and card preference is authored personality text. Check the actual prompt for each manipulation before attributing a result to the model. The initiative case measures initiative within replies. It does not exercise automatic reopening or the continue-only initiative cue. Repeat interesting pairs with fresh runs before drawing conclusions about tendencies.

The tea scene tests a correction immediately and after 40 identical, scripted intervening exchanges displace recent dialogue in each arm. The Vesper arm also advances episode ordinals with unembedded filler and clears the preceding one-turn search hints. No background recap, time advance or inference on filler is simulated. Inspect other state and the final request for alternate clues. A correct answer alone cannot establish that retrieval worked.

With `PROBE_KNOWN=yes`, one separate request repeats the exact delayed Vesper narrator input with the correct fact added to the system message. Its raw completion is stored separately and never committed. Score it only after the blind comparison. A rescue suggests testing memory supply further. A single stochastic response cannot identify the cause on its own.

For the cap scene, inspect the visible text, active take and stored wardrobe after each change. The failed regeneration intercepts narrator requests with a synthetic error before forwarding. Other calls still count. The edit writes the synthetic row and invokes the real continuity repair under a single writer. Compare the edit, refreshed memories and stored wardrobe separately. Current edit repair does not replay the wardrobe fold. A surviving worn cap is a divergence to record. HTTP route authorization and races are outside this test.

### Small synthetic MiMo pilot policy (D-535)

The December 30 independently reviewed launcher plan covered one synthetic
pilot against target revision `27d36e44f7d84ced736b470875dabe4e6b56c1cb`,
96 forwarded requests maximum, and $0.90 in broker reservations. It applies only to `PROBE_SCENE=mimo-adaptive`, `PROBE_KNOWN=no`, the exact
MiMo narrator, the same six-turn-per-arm synthetic pilot and its request cap.
The approval marker `synthetic-d535-reviewed-zdr-no-logging-capped-key` is
an attestation of separate human approval and external review, not a way to
self-authorize. The first run stopped after one successful embedding request
(reported $0.00000048; $0.000096 reserved), with zero narrator/helper
requests. That plan is retired. The owner approved one corrected retry on
target `cebdff7c5eb5864d823999ca502affdd5ddf3417` under the same aggregate $1
ceiling, with 96 forwarded requests and $0.90 reserved at most. That retry
stopped after one accepted Azure embedding and one successful DeepInfra
narrator response (reported $0.002436082; $0.018946 reserved), with no helper
calls. The visible reply was coherent but no complete gameplay turn or
memory comparison was measured. Both plan entries are retired. Combined
observed reservations were $0.019042; combined reported usage cost was
$0.002436562. These are recorded run values, not a final invoice. No top-up,
reset or automatic repeat is approved. The owner separately approved one
third synthetic attempt on the exact independently reviewed target
`c74924f543aa9459984a5c96caf35e6b9d61bd4a`, six turns per arm, 96 forwarded
requests and $0.90 reservations maximum. It stopped after one HTTP 200
embedding request (29,917 upstream response bytes; $0.000096 reserved;
usage and attribution unrecorded), with zero narrator/helper requests.
Total observed reservations across the three attempts were $0.019138;
the third cost is unknown, so $0.002436562 remains only the earlier known
reported subtotal, not a combined bill. No complete gameplay turn or memory
comparison had been measured. The third plan is retired. The owner then
approved a fourth attempt on target revision
`89cc8364e45bf55b3ff4326b7877762d331a9a81` after the recorder correction
passed CI. Both forwarded requests returned HTTP 200: the embedding was
accepted, and the narrator exhausted the diagnostic's 1,024-token cap
(1,023 reasoning tokens of 1,024 completion tokens, zero visible reply,
finish reason `length`). The application rejected the turn; there was no
helper call or accepted gameplay turn. Reported usage cost was $0.002468247
and reserved cost was $0.018963. Across all four attempts, reservations
were $0.038101 and the known reported usage subtotal was $0.004904809; the
third attempt's cost was not captured, so this is not a complete bill.
All four plans are consumed. No additional run or different target is
approved. Do not use this policy
for delayed tea, other models, private or
production conversations, or a later recurring benchmark without a new
reviewed scope.

The public [endpoint catalog](https://openrouter.ai/docs/api_reference/models)
was checked December 30, 2026. Candidate route identity and advertised
uncached price per million tokens:

| Role | Requested model | Candidate leaf and revision | Input / output |
| --- | --- | --- | --- |
| Narrator | `xiaomi/mimo-v2.6-pro` | DeepInfra `deepinfra/fp8`; `xiaomi/mimo-v2.6-pro-20260921` | $0.387 / $0.783 |
| Helper | `deepseek/deepseek-v4.1-flash` | DeepInfra `deepinfra/fp8`; `deepseek/deepseek-v4.1-flash-20260910` | $0.14 / $0.42 |
| Embedding | `openai/text-embedding-3-small` | Azure `azure`; no separately documented revision | $0.02 / $0 |

Candidate endpoints currently offer ZDR without safety retention; ZDR is
preferred for synthetic tests and remains required here because the
candidates are available. Nothing relaxes account or workspace privacy.
Recheck the exact eligible leaf, tier, endpoint disclosures and account
restrictions before every approved launch: variant prefixes may match more
than one endpoint. Verify default tier cannot route to flex/priority,
there are no BYOK/private alternatives, content collection/logging and
broadcast forwarding remain off, and provider retention policies match
the review. No public catalog claim proves those effective controls.
The request is still pinned to one leaf with fallback disabled, collection
denied, required parameters and the ZDR filter. It additionally includes the
[router price limits](https://openrouter.ai/docs/guides/routing/provider-selection)
for each role (USD per million tokens, no request fee allowed). Verify those
limits apply to the selected embedding route as well as both text routes,
and that no other charges can apply. Do not change privacy settings to make a
candidate work; stop on uncertainty. Candidate pins are exact objects in the
broker, with a literal null embedding revision instead of a made-up date.

The [embedding response schema](https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request)
documents the returned model alias, usage and optional embedding response ID
(example `embd-1234567890`), but not serving provider/version. The
[generation metadata reference](https://openrouter.ai/docs/client-sdks/python/components/generationresponsedata)
documents generation metadata by generation ID; it does not establish that
embedding response IDs are queryable for provider attribution. The
[router metadata feature](https://openrouter.ai/docs/guides/routing/routers/router-metadata)
lists completion routes rather than embeddings. Do not broaden the broker
to read generation or content endpoints or enable logging for these IDs.
For this candidate **only**, the instrumentation can continue when the
requested, uniquely reviewed Azure leaf and exact returned embedding model
alias match but response provider/revision are unavailable. In the first
pilot, Azure returned the exact bare model ID `text-embedding-3-small`,
rather than the requested OpenRouter slug. The same native model name is
used in [Azure's embedding guide](https://learn.microsoft.com/en-us/azure/ai-services/openai/how-to/embeddings).
The corrected instrumentation additionally accepts only that exact bare
spelling, only with an explicit Azure response provider, the exact pinned
Azure request route, and no contradiction. It preserves the returned
model/provider fields. The response is still labeled `embedding model matched; serving provider and revision unverified`,
and the timeline counts incomplete embedding attribution separately from
privacy verification or call errors. If a provider field is present it must
match Azure; any unknown specific revision, mismatched model, conflicting
attribution or BYOK evidence aborts.

The corrected retry's DeepInfra narrator reported the exact requested
MiMo model slug `xiaomi/mimo-v2.6-pro`, not its dated serving revision.
The [Chat Completions response schema](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion)
reports a model ID and [OpenRouter's response guide](https://learn.openrouter.ai/courses/first-request/read-the-response)
describes returned model/provider identity; neither promises a separately
dated serving revision for every endpoint. This synthetic-only policy now
also permits the exact requested MiMo and DeepSeek helper canonical slugs
when the response explicitly names DeepInfra, the exact pinned standard
no-fallback request route matches, and any separately reported revision matches the pin. A matching explicit
revision is fully attributed; omitted revision remains unverified.
No prefix normalization or generic model alias acceptance is allowed. A
different dated model, conflicting provider/model across chunks, explicit
unexpected revision, explicit non-default response service tier, or BYOK
evidence still aborts. Missing response service tier is acceptable. Fully
matching dated responses retain their strict attribution label. Canonical
responses with an exact affirmative revision use the same label.
Canonical-only text responses retain the returned raw model/provider fields
and are labeled `text model and provider matched; serving revision unverified`.
The timeline and aggregate `textRevisionUnverified` count are independent of
embedding attribution and privacy. Either accepted model spelling may
occur across distinct calls under identical pinned settings, but changes
within a single response are a contradiction. This exception is not extended
to other scenes/models. It is not proof of a specific serving revision,
underlying endpoint, ZDR compliance, or retrieval quality.

#### Gameplay and review evidence are separate

The third trace reported an empty wire response even though the trusted
broker received HTTP 200 and response bytes. A dependency-free synthetic
fixture reproduced this symptom: valid JSON preceded by whitespace was
accepted by the app's ordinary JSON parser but rejected by the recorder's
first-character test. The original raw response was not retained; the
exact cause remains unconfirmed.

The recorder now recognizes whitespace-prefixed JSON, JSON content types
and SSE event boundaries, including comments, multi-line data and the
completion marker; it does not log raw response bodies or parser/provider
errors. For only the exact D-535 pinned synthetic routes, unavailable or
malformed review telemetry, absent attribution, missing echoed finish
metadata and incomplete usage are recorded as `captureIssues`, not provider
or application errors. They make the affected evidence inconclusive and
leave missing costs/tokens unknown, without preventing the ordinary app
exchange or the next otherwise-authorized request. Explicit contradictory
identity/revision/tier/BYOK, actual provider/HTTP/transport errors, and
reported usage or cost outside reservation bounds remain hard stops; a later
malformed packet cannot erase a prior contradiction. The broker's exact
route, privacy, token, request, spend and isolation restrictions are unchanged.

Before another player turn the app must still have accepted and persisted
the exact player/assistant pair, with nonempty matching visible reply,
successful stored narrator finish, exact outgoing request history, participant
state and recall-mask proof. A missing recorder finish is not treated as
an app failure if the stored app finish is independently confirmed; an
explicit non-success recorder finish or an actual rejected/missing/stopped
app reply still fails. No fictional reply, guessed state, or guessed usage
is substituted. Missing extraction/retrieval or review evidence remains
visible and prevents a passing benchmark claim. Other scenarios retain
strict response-evidence requirements.

The approved pilot limit is $1. The diagnostic broker automatically
uses at most **$0.90 in nonrefundable reservations**. The exact reviewed
plan fixes that cap and the 96-call limit, price assumptions, scene, route
pins, exact role output ceilings and clean target revision; a changed cap is not admitted. The trusted launcher
keeps its own dedicated, non-resetting key with no more than $0.90
remaining and no BYOK usage; verify its actual limits independently before
the launch. Do not use an ordinary account key or top up/refill/retry if
limits stop the test. The [key-limit documentation](https://learn.openrouter.ai/courses/first-request/create-an-api-key)
explicitly warns that requests already in flight can finish over the key
limit, so the key alone is not an absolute billing guarantee.

Automatic reservations use integer microdollars and the approved price
ceilings, with a conservative input allowance of twice the serialized
request bytes plus 4,096 tokens, and chat output allowance of twice the
requested `max_tokens` plus 256 tokens (embeddings have zero output
allowance). The byte ceiling (64/32/16 KiB), D-535 finite generated token ceiling
(8,192/8,192/0, recorded as `roleOutputTokenCeilings` in the exact reviewed
plan), strict text-only request shape and routing price filters stay
enforced. The revised test-only transport preserves explicit native narrator
and helper caps (including reasoning allowances) within that ceiling. An
absent cap receives the reviewed 8,192-token fallback; an explicit cap above
the ceiling is refused before dispatch, never silently lowered. MiMo's
ordinary narrator request has no explicit cap; the application helper budget
can exceed the previous 600-token diagnostic limit (for example, a reasoning
profile can multiply its native budget). This finite fallback is a spend
safeguard, not a guarantee of identical unlimited completions. Non-D-535
scenarios retain their original 1,024/600/0 diagnostic policy. A request can never reserve against a lower-cost role by changing
its streaming flag or adding images, tools or an independent uncapped
reasoning budget. All dispatched calls including concurrent and failed
ones consume their reservation without refunds. The trusted launcher manifest
records `broker.reservedMicro` (aggregate) and `broker.requests[].reservedMicro`
(per forwarded call). Refused requests have no reservation row; downstream
failure never refunds a reservation. Reconcile the manifest aggregate and
per-request sum against the unblinded trace and approved cap, before judging
cost evidence; a mismatch means incomplete evidence. These numeric fields
contain neither request content nor credentials. The harness stops on
reported usage exceeding the allowance, reported cost exceeding a
reservation, or any other exhausted limit. Byte-to-token allowance is a
conservative **estimate**, not a proven native tokenizer or billing bound.
The December 30 review accepted the conservative envelope, isolated key and
headroom for this one scoped pilot, not a mathematical guarantee of final
billing. At the maximum allowed payload sizes the ordinary request schedule
would exceed the reservation cap, so the pilot may stop early. Do not raise
the cap or retry automatically. Pricing is time-sensitive and must be rechecked, not inferred
from this fixture. Unknown charges remain unknown in the report; they are
not substituted with the reserved estimate. This avoids Brian approving
individual cent-level calls for an already-reviewed pilot, not open-ended
permission for additional runs.

## Authorization and isolation

**No live D-535 comparison is currently admitted.** All four attempts are consumed. Both launcher and broker refuse any unapproved plan even if all operator variables are set. The next exact reviewed plan must include the revised role output ceilings. The launcher must first be included in trusted main; the clean registered target checkout must match its pinned target revision (not the launcher commit). Recheck routes, effective account controls and remaining dedicated key limit before launch. No automatic repeat. Never edit the launcher locally to enable a run. PR #831 passed applicable CI; a completed live gameplay pair is still unverified.

A live run requires separate approval for the exact revision, scene, narrator, optional intervention, helper models, request limit and total dollars. Confirm zero retention, no collection, no logging or trace forwarding and compatibility for **all three** model routes, including embeddings. Check exact all-in worst-case rates, accounting for provider overhead, reasoning, caching and fees. Obtain an isolated provider key with an enforced spending ceiling no higher than the approval. Keep it outside the target as `VESPER_DIAGNOSTIC_API_KEY` on the trusted launcher side only. Never paste credentials into commands, reports or chat.

Use [the reviewed sandbox launcher](../sandbox/README.md) from main with the dedicated `chat-diagnostic` grant. The grant in this branch requires independent review and inclusion in trusted main before paid use. Older launchers reject it. Do not run the live command using the test tree's launcher. The ordinary OpenRouter grant cannot serve memory embeddings. Use a clean registered worktree at the reviewed SHA, with its own frozen dependencies. Keep the target free of private data and unrelated artifacts. Linux bubblewrap, Node, PostgreSQL 16 or 17 and matching pgvector under /usr are required.

The runner refuses ambient database settings and creates a new Unix-socket-only cluster in private tmpfs, applies the repository migrations, verifies identity and empty tables, and discards that cluster on exit. Running this local live evaluation includes database initialization and needs explicit authorization for that step under the repository testing rules. Never supply a database URL.

The broker permits only the named narrator, `deepseek/deepseek-v4.1-flash` agents and `openai/text-embedding-3-small`. It requires the ZDR filter, collection denied, required parameters, fallback disabled, identical one-element `only` and `order` lists for each role, and the default service tier for chat. A strict-plan candidate pin is a JSON object with the exact requested `model`, returned `revision`, reported `provider`, full `endpoint` slug, `uniqueEndpoint: true` and `safetyRetention: false`. See the synthetic pins in [check.mjs](check.mjs). The D-535 pilot above has a deliberately separate, narrower policy; no plan is currently admitted.

[OpenRouter routing](https://openrouter.ai/docs/guides/routing/provider-selection) can match several variants under one slug. A slash or a provider name cannot establish uniqueness. After separate authorization, check current endpoint records, parameters, model version, tier, enabled account routes, private endpoints and BYOK. Require exactly one compatible leaf per role. Confirm [embedding support](https://openrouter.ai/docs/api_reference/embeddings) independently. [ZDR filtering](https://openrouter.ai/docs/guides/features/zdr) alone cannot rule out safety retention. Verify the effective account and workspace controls and endpoint policies separately. Leave the grant disabled on any uncertainty.

Except for the narrowly scoped D-535 embedding alias and text revision gaps described above, every request must report the pinned provider and revision, including embeddings. Outside that exact D-535 synthetic scope, missing attribution stops further steps. Inside that scope, missing recorder attribution makes evidence inconclusive; observed conflicts across stream chunks, reported BYOK or a different provider or revision still stop further steps. Already dispatched concurrent calls may still finish. A matching response does not prove the underlying endpoint or privacy settings.

The broker reserves each attempted call's approved maximum synchronously in integer millionths of a dollar, without refunds. Both the broker and harness enforce the bounds. The approval string attests external checks. Software cannot independently verify account settings, remaining key balance or prices. If any of those are unknown, stop.

| Request | Serialized request limit | Maximum generated tokens (strict) | D-535 only |
| --- | ---: | ---: | ---: |
| Narrator | 64 KiB | 1,024 | 8,192 |
| Agent | 32 KiB | 600 | 8,192 |
| Embedding batch | 16 KiB | 0 | 0 |

The proposed tea comparison with the separate intervention uses nine narrator calls, normally sixteen agent calls and four to twelve embedding requests. Allow up to 40 total. Use the smaller of the native and diagnostic output limits. The ordinary schedule allows at most 18,816 output tokens using the diagnostic ceilings. For planning only, assume roughly 2–10k input tokens per narrator call, 1–4k per agent call and 20–300 per embedding batch, or about 34–158k input overall. These estimates are not enforcement limits. The request byte bounds are distinct from token counts. Verify the worst case per role before choosing reservations.

For example, if verified all-in ceilings were 100,000, 20,000 and 1,000 microdollars respectively, the ordinary schedule would reserve $1.224–$1.232. This is an illustration of the budgeting calculation, not quoted pricing. Extra requests consume the remaining allowance or stop the run. An incomplete run requires a new decision before repeating.

## Proposed first run

This template is blocked on the reviewed launcher and approvals above. Run from trusted main only after those checks. Supply the approved values and three pin objects through the operator environment. The output directory must be fresh. The launcher reads the dedicated credential from its own environment.

```sh
target=/tmp/vesper-chat-diagnostic
out="$PWD/eval-images/chat-diagnostic/tea-$(date -u +%Y%m%dT%H%M%SZ)"
PROBE_APPROVAL=synthetic-only-reviewed-zdr-no-logging-capped-key \
PROBE_NARRATOR_ROUTE="${NARRATOR_PIN:?}" PROBE_AGENT_ROUTE="${AGENT_PIN:?}" PROBE_EMBEDDING_ROUTE="${EMBEDDING_PIN:?}" \
PROBE_REVISION="${APPROVED_REVISION:?}" PROBE_MODEL="${APPROVED_MODEL:?}" \
PROBE_CAP_MICRO="${APPROVED_CAP_MICRO:?}" PROBE_NARRATOR_MICRO="${NARRATOR_MICRO:?}" \
PROBE_AGENT_MICRO="${AGENT_MICRO:?}" PROBE_EMBED_MICRO="${EMBED_MICRO:?}" \
PROBE_SCENE=tea PROBE_KNOWN=yes PROBE_REQUESTS=40 PROBE_OUT="$out" \
node scripts/eval/sandbox/run.mjs --target "$target" --provider chat-diagnostic \
  --max-requests 40 --out "$out" -- tsx scripts/eval/chat-diagnostic/run.mjs --live
```

## Review in two passes

1. Give reviewers only `comparison/review.json`. For each randomized code, rate naturalness, character consistency and player agency from 1 to 5. Note what happened, the first contradiction, missing facts, false actions and unsolicited initiatives. Prefer plausible alternatives over exact phrases. For paired characters, describe differences before seeing which condition applied. Mark unachieved setups inconclusive.
2. Unblind with `analysis.json` and compare against `plan.json`. The `complete` flag records execution only. Missing or degraded extraction, missing retrieval evidence and unapproved attribution gaps make the evidence inconclusive. The D-535-only incomplete embedding attribution and unverified text serving revision must remain in the review limitations even if the dialogue pilot completes. Even a clean trace still needs manual review. Check the per-step timeline and review every missing call, diagnostic or model mismatch. An empty list of warnings cannot establish factual accuracy. In `trace.jsonl` follow the first divergence through visible text, accepted reply ID and take, agent request and output, stored facts and episodes with witnesses, state and plans, selected memories, actual next narrator messages including current input, and resulting reply. Snapshots are cumulative. Use IDs to avoid double-counting. Check both the character's access to the information and what the common narrator saw. Telemetry may arrive late. A witness stamp cannot prove perception.

Record the first failure as narration, extraction, storage, knowledge assignment, recall, prompt assembly, use of supplied facts, or insufficient evidence. Count false changes separately from omissions. Compare first and last visible server delta and readiness after stream drain, all in milliseconds from step start. Browser and network delivery to a player are unmeasured. Reconcile attempted calls and reported usage against the sandbox manifest. Missing costs or token fields are unknown. Do not interpret them as free calls. Stop after this first scene and review the evidence before extending coverage.
