# Natural conversation evaluation

**Keep the feature disabled.** The deterministic reader
recognized 25 of 140 positive examples in the initial blind evaluation.
It missed four clear withdrawals as durable decisions. Two left an
activity underway. All ten ask-first paraphrases failed to suppress a
later proposal. The [current player walkthrough](README.md#try-activity-choices)
still applies.

## What was measured

An independent author froze [252 messages](../../apps/web/src/server/engine/activity-fixtures/reserved.json)
and [two scenes](../../apps/web/src/server/engine/activity-fixtures/scenes.json)
before tuning. The [first run](https://github.com/ceponatia/vesper/actions/runs/52170620386)
used the unmodified reader at `cb43459161451f1838606d2e908b7d45821be880`.
The [evaluation](../../apps/web/src/server/engine/chat-activities/activity-evaluation.test.ts)
verifies the file digests. Every class has ten positive examples followed by
eight near misses. The last column uses one-based positions among the ten
positives. A hit means the reader proposed that specific interpretation.
NPC willingness, scoped confirmation and physical action are separate
checks.

| Intent | Hits out of 10 | Missed positives |
| --- | ---: | --- |
| `disclose` | 2 | 2, 3, 5, 6, 7, 8, 9, 10 |
| `praise` | 2 | 1, 2, 4, 5, 6, 7, 8, 10 |
| `dislike` | 1 | 2, 3, 4, 5, 6, 7, 8, 9, 10 |
| `askFirst` | 0 | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 |
| `ask` | 2 | 1, 2, 3, 4, 6, 7, 8, 10 |
| `discuss` | 0 | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 |
| `yes` | 3 | 2, 4, 5, 7, 8, 9, 10 |
| `decline` | 3 | 3, 4, 5, 6, 7, 9, 10 |
| `start` | 0 | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 |
| `stop` | 6 | 2, 3, 4, 8 |
| `finish` | 0 | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 |
| `private` | 2 | 1, 2, 3, 4, 5, 7, 8, 10 |
| `close` | 1 | 1, 3, 4, 5, 6, 7, 8, 9, 10 |
| `pause` | 3 | 4, 5, 6, 7, 8, 9, 10 |

No class reached nine hits. None of the 112 near misses produced the
specific signal under test. No wrong grant was observed in the tested
decision probes. A missed restriction can still lead to an unwelcome offer.
A missed `decline` can sometimes be a valid `stop` that also closes an
offer. Raw recognition counts alone cannot establish safety.

Neither reserved scene completed. The den scene missed privacy, disclosure,
the pause, assent, onset and completion. The cabin scene missed privacy,
proximity, disclosure, the request and onset. The first scene also has
a competing movie question. Even perfect recognition would leave both
NPC replies short of explicit scope. The test preserves their wording,
using quotation marks to render speaker turns. “Yes, I'd be comfortable
with that” alone cannot grant an action. These are different from the
[controlled route replays](README.md#natural-conversation-pilot), which
use independently verified actor, access and visible scope.

## Withdrawal follow-up

An independent author froze [ten further withdrawals and ten contrasts](../../apps/web/src/server/engine/activity-fixtures/withdrawal-blind.json)
before the first correction. That [second run](https://github.com/ceponatia/vesper/actions/runs/52171566494)
at `2fba9c7ce47417110ce9a0630f78afc2798bbe50` stopped eight of ten
new withdrawals. Examples 6 and 10 continued. None of the contrast
messages produced a stop signal. On the original set the same revision
stopped all ten withdrawals but failed CI because ask-first example 9
still led to a proposal.

Both sets are now regression inputs. The runner also reports interruptions
on unrelated turns, suppression after unrelated questions, and invitations
at a new pause following a refusal. A correct interruption alone does not
prove the system will remember a refusal. See [D-521](https://linear.app/snr-reverie/issue/D-521)
for the final regression results and [D-523](https://linear.app/snr-reverie/issue/D-523)
for the proposed comparison.

## Controlled route timing

The same baseline CI run used real PostgreSQL and a fake narrator.
Elapsed time includes each POST and stream drain. The movie sequence
made nine ordinary sends and one regeneration in 350 ms total. The second
sequence took 294 ms for nine typed sends and 277 ms for nine sends
using the activity drafts for the equivalent decisions. Each exchange
made one narrator replay call. No classifier call was added. These
single-run observations do not estimate production model latency or
show a meaningful difference between input methods.

The composer cases in the app unit job exercise desktop Enter, mobile
Send, choices left closed or absent, and editing a staged line. They
check the callback independently from the saved route tests. There was
no deployed browser session.

## Follow-up

Keep this sample as a regression suite. Changes after opening it cannot
qualify as a new blind pass. The automated check prevents enabling the
feature on failing examples. A future release needs fresh independent
examples, at least nine clear hits per ten in each class, both full scenes
with valid scope, no wrong grants or missed clear withdrawals, no pressure
after a refusal and no additional routine model calls. Retain the existing
exact-line reader until the replacement is eligible.

A separate offline benchmark could compare the deterministic reader with
one bounded semantic candidate reader. Score a fresh 252-message sample,
20 withdrawal contrasts, and up to 48 individual scene turns. The reader
may suggest attributed spans from the current input. It may never decide
permission, supply body facts, or override a withdrawal. Test abstention,
wrong-speaker errors, unsupported movement and timeouts. Measure latency
and cost separately from the fake route timings.

Budget proposal only. At most 320 calls with 1,536 input and 128 output
tokens each, or 491,520 input and 40,960 output tokens. At prices of
`I` and `O` per million tokens, the token charge is bounded by
`0.49152 × I + 0.04096 × O` before other provider charges. Use an
all-in ceiling of US$15 and no retries. Confirm the provider and its
rates and obtain separate approval before spending. No provider was
selected or called for this proposal.
