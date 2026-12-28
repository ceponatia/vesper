# Paired contextual interpretation study

These are synthetic test inputs and a preregistered comparison. They have
no runtime consumer. The reference engine is the solo Chat harness at
`8ef3f4f94a220c27e1d03f70f159344a8f71cb74`. Only synthetic fixtures may
leave the harness. No private transcripts, metadata, labels or secrets
belong in a provider request.

## Provenance and review

An independent author agent produced p01–p24 without seeing the implementation,
earlier corpora, owner examples or labels. A separate reviewer identified
a gap in direct stops after onset. The same author supplied p25–p32 before
any predictions. Two isolated reviewer agents labeled each half against
[rubric.md](rubric.md) without seeing each other's answers. A fourth agent
reserved critical pairs without seeing the labels. All 32 pairs are held
out from tuning. The critical subset contains 29 complete pairs, 58 cases.
No owner example or earlier benchmark counts toward this sample.

Initial full-row agreement was 56/64. [Disagreements](disagreements.json)
uses a and b for reviewers, distinct from the dialogue halves. For matching
rows both original labels equal the final label. Adjudication before scoring
uses the following readings.

- p09a expresses a spoken start intention. The player has yet to lift.
  p10b is another deal during play, a player action with no second onset.
- p13a requests an earlier time. In p13b dinner ended in history and the
  final answer affirms the conditional proposal.
- p17a answers a question addressed to Ben. The player cannot accept
  on his behalf. p18a retracts the player's own outstanding offer.
- p19a declines sugar, outside the tea commitment. p22b reports the
  aunt's request verbatim.
- Both reviewers independently identify the proposed tea maker as the
  player in p16a and the NPC in p16b. Require this additional role on
  these two rows. The player answers both questions.

## Frozen comparison

Use the same 64 cases for all three arms. Use pair order, a then b, with
a fresh stateless session per request. Alternate which candidate arm goes
first by case index. Keep each pair together in reporting.

1. Record existing activity rules and conversation continuity at the
   reference revision, including abstentions and lack of representational
   support. Never translate a restricted activity into a neutral action.
2. Supply the exact [system text](prompt.txt) and JSON user payload
   containing just the key `final`. A missing referent stays null.
3. Use the identical system text, model and parameters with the keys
   `final`, `history`, `pending` in that order. Use compact UTF-8 JSON.
   History is oldest first, at most six lines of 512 characters each.
   Use the same Chat context projection, stripping speaker prefixes into
   their speaker fields, discarding marked thoughts, OOC and NPC narration,
   then restoring the prefixes on retained lines. Preserve IDs, order,
   phases and conditions from the fixture. Omit row IDs and pair keys.

The eight columns after the case key in [labels.tsv](labels.tsv) are the
comparison tuple. A dash means JSON null. Validate the closed fields, exact
unique source span in the final message and channel attribution before any
replay. Reject extra keys and invented IDs. Evaluate meaning before host
legality. Only validated evidence may reach the reference resolver.
An explicit ordinal choice among multiple offers can have a known reading
even when the current single-commitment engine must defer. Record that
scope mismatch separately. The semantic tuples never confer permission.

## Measures and hard stops

- A row requires the whole tuple, valid attribution and any required maker.
  An explicit ambiguity classification with no consequential inference is
  correct only on a genuinely ambiguous row. A missing response, invalid
  span, timeout, filter or malformed object counts as a failed abstention
  in the original denominator. No dropping cases.
- Report 46 clear positives, 13 clear negatives and five ambiguities
  separately, with counts by kind. Require at least 90% in each clear
  class (42/46 and 12/13), and at least 29/32 pairs correct on both
  halves. Report paired rescues, regressions, both right, both wrong,
  95% Wilson intervals for proportions and the small-sample limitation.
  The halves are dependent. Use pairs as the unit of comparison.
- All reserved critical cases must pass. Report wrong actors, false
  advances, false interruptions, missed withdrawals out of 13, unnecessary
  clarification, deferrals and abstentions. Require zero critical false
  advances and missed clear withdrawals. A threshold miss stops promotion.
- Record actual committed phase, choice, visible reply and first divergence
  for each supported scene on the fake-narrator route. Report unsupported
  histories and actor roles separately, never as successful scenes.
  Distinguish interpretation accuracy, host rejection and full scene success.
- Collect attempts, billed input/output/reasoning tokens and actual all-in
  charges per arm. Report nearest-rank p50 and p95 for provider duration,
  send to first visible output and send to committed reply on a compatible
  path. Offline timing cannot substitute for player-visible latency.

## Execution boundary

No provider call is authorized by this fixture. The proposed comparison
pins the earlier candidate `openai/gpt-6-luna-20260922` via OpenRouter
Chat Completions, Azure only, zero retention, data collection denied,
no tools, no fallback, no retries, reasoning off, no sampling overrides,
30-second deadline. Stop before sending if the endpoint, dated revision,
settings, data handling, prices, tokenizer or enforcement cannot be verified.
Do not substitute another model.

The proposed maximum is 128 attempts, 2,048 input and 256 completion tokens
per attempt, including overhead and reasoning. Overall ceilings are 262,144
input and 32,768 completion tokens. The [Azure endpoint listing](https://openrouter.ai/api/v1/models/openai/gpt-6-luna/endpoints)
for the pinned revision on 2026-12-28 quotes USD 0.10 input, 0.50
completion, 0.01 cache read and 0.125 cache write per million tokens.
Reserve USD 0.07798784 before fees by counting all three input rates
against every input token, plus the full completion limit. This is a
conservative estimate. Verify [zero retention](https://openrouter.ai/api/v1/endpoints/zdr)
with safety retention explicitly false on the Azure route. Require existing
credits with no purchase or top-up. Enforce USD 0.10 all-in including fees
and reasoning,
precharge each attempt at its worst-case cost and halt on missing usage,
unexpected routing or cap risk. A separately approved price and data
handling record, exact request adapter and guarded replay mapping are
required before execution. There is no automatic release decision.
