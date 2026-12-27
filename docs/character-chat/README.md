# Character chat

The sessionless chat lane: the player talks to saved library characters directly — no
world, no session, location conveyed only through narration. The unit is a
**conversation** (`character_chats`): one character hosts many conversations (a main story
beside a fresh alternate universe), each with its own transcript, rolling summary, and
per-participant state, and a **memory group** deciding what carries across
([../memory.md](../memory.md) §Memory keying).

It is a primary feature, not a test harness: it carries its own tracked state, long-term
RAG memory, evolving attributes, a scenario system, a stage-driven relationship arc,
in-game time, structured wardrobe, and scene images. A conversation holds a **roster of up
to 4 full characters** ([multi-character.md](multi-character.md)) — narrative presence
instead of locations, one ensemble prompt frame, a per-conversation relationship matrix. It
carries **no** locations, exposure mask, or story threads.

Chat leads new interaction, state, and narration patterns; **Worlds**
([../engine/README.md](../engine/README.md)) is the other live lane, reached
through the `/worlds` front door. Where a shared mechanism exists — memory scope, the
reaction curve, disposition rendering, narration shape, artifact stripping, the
generate-timeout race, the draining stream Response — there is **one implementation**, and
the chat lane must never re-fork it.

## Natural conversation pilot

**Release is blocked pending language coverage.** In the current player
build, use the Activity drafts below or type the same wording for a new
decision. You can still withdraw in plain language. The examples here
describe the gated Chat replays. No setting in the composer enables them.

In both replays the character and persona are adult humans, alone together
by the time permission is given. The character has a willing role and
verified bare feet. The player has no selected interest.

1. Tell the character “I like feet.” Later, write “I sit beside you on the
   couch.” Then “We’re alone.” and “We watch the movie.” When you type
   “The credits roll.” the character can offer or keep watching. A
   character who waits can still answer a direct request.
2. If the character clearly offers to let you smell their bare feet
   without touching, answer “Yes, please.” Wait for their acknowledgment.
   Then write “I lean in to smell your feet.” A quiet turn continues the
   activity. “Please stop.” ends it.
3. In a separate chat try “I sit beside you on the bed.” Ask “Could I
   smell your feet?” If the character wants privacy, establish it and
   ask again. Wait for a clear answer before starting. “I finish up.
   I sit back.” records a voluntary end. An agreement to discuss a
   different activity gives no permission to perform it.

See [how initiative works](initiative.md#during-an-ordinary-solo-exchange)
and [the language evaluation](activity-evaluation.md) for supported
evidence and gaps.

## Try activity choices

Use a regular one-on-one conversation with a human character and a human
persona. Give both an explicit adult age. In the persona profile, set
**Intimate interest** to **Foot fetish**. Select that persona in the chat
scenario. This makes the controls available without telling the character
anything about the player's interest.

For a repeatable invitation example, set the same interest in the character's
Personality editor. Open **Refine intimate preference** and **Activity and
role overrides**. Choose **Sniff feet · Recipient**, **Enjoys it** and
**Volunteers**. Save the character. Equip an outfit that leaves the feet bare
in the [wardrobe](wardrobe.md). Unknown coverage blocks the start.

1. Open **Activity choices** above the player composer. Choose **Share my
   interest**, review the draft and send the unchanged line.
2. Choose **Take a private sofa break** and send it. This establishes a
   private arrangement in the story. The character can now offer without
   another request. The character may also wait or decline.
3. If offered, send **Agree to the offer**, then **Start without touching**
   separately. For a direct request use **Ask to smell their feet**. If a
   condition comes up, meet it and ask again.
4. Send **Withdraw from the activity** to end an offer or interrupt the
   action. **Stop** beside the composer cancels a streamed reply. **Finish
   and sit back** records a voluntary ending.

The footjob option opens a discussion only. The activity menu shows the
observable outcome. It hides for narrator input, OOC notes, staged photos,
archived chats, additional participants and Worlds. Free text can withdraw
agreement. New grants require exact player lines. See [turn
preparation](pipeline.md#activity-decisions-before-narration).

## Authored scenarios

From an adult character’s **Chat** tab, start a new conversation and optionally
choose **Before the Light Goes: The Roommate Shoot** under **Scenario**. **None**
starts an ordinary chat with the usual memory and preset options. The premise
and roommate relationship belong to the fresh conversation, not the Library sheet.
Scenario history does not enter ordinary shared-history chats.

A fresh run opens with an authored message: the player is on the living-room
sofa when their roommate comes downstairs to ask for photography help. This is
saved as the first message in the normal transcript, so it survives reload and
the narrator can read it on the first player turn. No model call is needed to
start. Help with the shoot, make a smaller offer, decline, or leave in your own
words using the regular composer. There is no choice card. Approving a setup or agreeing on a keeper is separate from accepting
a proposed change in scope or anything personal. The scenario records a text
result; it does not make images, publish content, or schedule another shoot.

During the normal post-turn continuity pass, explicit player and character
evidence can propose an authored transition. The server checks the starting
stage and scope, stores accepted changes with chat state, and gives the next
reply the settled facts. Failed or uncertain evidence does not advance the
shoot. Retakes restore the same pre-exchange anchor as ordinary chat. Only the
narrator's scenario instruction knows the character's private motivation; the
stored run and ordinary scenario/transcript APIs do not add that information.

**Letters at the Door** was a completed smoke test. It is no longer available to
start or replay; old conversations and their saved records are retained.

## Reading order

| Doc                                          | What it covers                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [pipeline.md](pipeline.md)                   | The exchange lifecycle (lock → kind → window → drift → recall → prompt → stream → settle) |
| [physical-legs.md](physical-legs.md)         | The optional contact, guidance and `romantic_touch` permission legs                       |
| [post-turn.md](post-turn.md)                 | The fan-out (pulse ‖ three extraction legs), the folds it writes, and the detached jobs   |
| [reply-failures.md](reply-failures.md)       | How a zero-token reply is classified, persisted, and surfaced                             |
| [exchange-trace.md](exchange-trace.md)       | The durable per-exchange trace: stages, context coverage, correlation, inspector and CLI  |
| [prompts.md](prompts.md)                     | Prompt assembly: the cache split, the "Right now" digest, state-as-narration, RAG         |
| [narrator-craft.md](narrator-craft.md)       | Reply discipline, narration shape, viewpoint, dialogue tagging, output cleanup            |
| [perception-gates.md](perception-gates.md)   | The intimate gate, sensory allowance, physical consistency, the minor fence               |
| [state.md](state.md)                         | The per-character row and the chat-wide scenario, retake rollback, feeling, drives        |
| [wardrobe.md](wardrobe.md)                   | The wardrobe resolve seam, the garment store, the player's own wardrobe                   |
| [scene-memory.md](scene-memory.md)           | The narrator-imagined setting and its background sketch                                   |
| [plans.md](plans.md)                         | Commitments that come due on the story clock, whereabouts, the meanwhile pass             |
| [body-state.md](body-state.md)               | Scene environment and body surface: wetness, contact marks, deposits, transfer            |
| [affordance-cues.md](affordance-cues.md)     | The affordance read, its cue memory, and the garment domain                               |
| [visual-memory.md](visual-memory.md)         | Recognizable features and the narrator's own cue record                                   |
| [physical-guidance.md](physical-guidance.md) | Constraints and premise checks compiled from committed state                              |
| [supporting-cast.md](supporting-cast.md)     | Recurring named side characters, and the player↔narrator composer register                |
| [initiative.md](initiative.md)               | The character reaching out first, and unprompted "remember when" callbacks                |
| [multi-character.md](multi-character.md)     | The ensemble: roster, narrative presence, prompt frame, relationship matrix               |
| [images.md](images.md)                       | Player photos, character-sent selfies, and the look/place reference anchors               |
| [agent-reasoning.md](agent-reasoning.md)     | Admin-only per-chat reasoning profiles, budgets, rollback semantics, telemetry            |
| [api.md](api.md)                             | The `/api/chats` HTTP surface and the lane's diagnostic codes                             |

## Where things live

- **Exchange orchestration** — `server/engine/chat-pipeline.ts`; focused preparation, contact, guidance, narrator construction and member settlement live in `server/engine/chat-turn-{prepare,contact,guidance,prompt,settle}.ts`; reply streaming, Stop, and watchdogs live in `server/engine/chat-reply-stream.ts`
- **Prompt previews and shared cuts** — `server/engine/chat-prompt-preview.ts`, `chat-visual-state-cut.ts`, and `chat-prompt-input.ts`; reply repair and deletion live in `chat-message-edits.ts` and `chat-delete.ts`, and the transcript-edit continuity repair — summary re-fold, memory retract/re-extract, voice-ring scrub — in `chat-continuity-repair.ts`
- **Reply persistence, rerun cuts and take history** — `server/engine/chat-reply-store.ts`
- **Model stream** — `server/engine/character-chat.ts`
- **State types, seeds, time, pulse rules, and readout** — `server/engine/chat-state/{types,seed,time,pulse-rules,readout}.ts`; **state persistence, rollback, edits, and atomic surface settlement** — `server/engine/chat-state/{store,snapshots,edit,surface-transfer}.ts`; **pulse and authorized outfit folds** — `server/engine/chat-state/{pulse-agent,outfit-evidence,outfit-fold}.ts`; **finalization and member settlement** — `server/engine/chat-state/{finalize,ensemble}.ts`, exposed through `server/engine/chat-state.ts`
- **RAG client (recall / the three extraction legs / write)** — `server/engine/chat-memory.ts`
- **Extraction field library + the composed legs** ([post-turn.md](post-turn.md)) — `server/engine/prompts/chat-extractors.ts` (pure) + the per-leg schemas / `mergeChatExtractions` in `contracts/turns/chat-archivist.ts`
- **Per-turn query-embedding cache (one embed, every leg)** — `server/memory/query-embeddings.ts`
- **Rolling summary + fold job + rebuild** — `server/engine/chat-summary.ts`
- **One-turn player-input reads (cue / scene movement / sensory focus / reply gates)** — `server/engine/chat-intent.ts`
- **Memory callbacks (gate / selection / ring)** — `server/engine/chat-callback.ts` (pure cue) + `retrieveChatCallback` in `chat-memory.ts` + `chatCallbackLine` in `prompts/character-chat/turn-notes.ts`
- **Emotional weather (feeling / momentum / bruise)** — `server/engine/chat-feeling.ts` (pure) + wiring in `chat-state/pulse-agent.ts`; pacing in `lib/chat-pacing.ts`
- **Player photos (upload / claim / vision)** — `server/images/upload.ts` (`uploadChatAttachment`) + `asset-chat-files.ts` (`claimChatAttachments`/`deleteChatUploads`) + `server/engine/chat-vision.ts`; composer prep in `components/chat/attachment-file.ts`
- **Selfies (triggers / gates / retry)** — `server/engine/chat-selfie.ts` (pure) + pulse `sentPhoto` + `chatSelfieLine` in `prompts/character-chat/turn-notes.ts` + the selfie branch in `images/character-scene.ts`; "Failed" placeholder in `components/chat/chat-scene-moments.tsx`
- **Scene reference anchors (look / place)** — `server/images/chat-look.ts` (key + renders) + `server/engine/chat-reference-enqueue.ts` / `chat-reference-images.ts` (jobs) + consumption in `images/character-scene.ts` and `scene/queue.ts`
- **Drives (schemas / gate / updates)** — `contracts/personality/drives.ts` (pure registry) + `buildDrivesSection` in `prompts/character-chat/state-sections.ts` + the progression fold in `chat-state/character-fold.ts`
- **Initiative (the reopen opener)** — `server/engine/chat-initiative.ts` (pure cue) + the `initiative` flag through route/pipeline + the pickup-strip button
- **Multi-character (roster / ensemble / matrix)** — `app/api/chats/[chatId]/participants/*` + `…/relationships/route.ts` + `app/api/characters/[id]/relationships/route.ts`; `server/engine/chat-relationships.ts` (seed/load/upsert); roster selection in `prompts/character-chat.ts` and ensemble composition in `prompts/character-chat/ensemble.ts`; `mentionsCharacter`/`spokeInReply` in `chat-intent.ts`; the per-member personal pass (`runChatPersonalNotes` in `chat-memory.ts` + `prompts/chat-personal-notes.ts`) + `settleEnsembleMember` in `chat-state/ensemble.ts`; UI in `components/chat/chat-roster-panel.tsx` + `chat-relationships-editor.tsx` + `components/characters/relationships-editor.tsx`
- **Scene memory (schema + merge + movement switch)** — `contracts/turns/chat-scene-memory.ts`
- **Supporting cast (schema + merge)** — `contracts/turns/chat-supporting-cast.ts` (pure) + `buildSupportingCastSection` in `prompts/character-chat/state-sections.ts` + the finalize merge in `server/engine/chat-state/narrative-fold.ts`; panel in `components/chat/chat-supporting-cast-panel.tsx`
- **Narrator input** — `wrapNarratorInput`/`narratorInputNote` in `prompts/character-chat/turn-notes.ts` + `inputMode` through route/pipeline (`meta.inputMode`) + the composer toggle in `chat-composer.tsx`
- **World beats (Worlds)** — a durable transcript trace of travel / time-skip / scene-ended events, `meta.worldBeat = { kind }` on an ordinary `role: "assistant"` row (no migration), the phrased line on `content`. Phrasing `apps/web/src/lib/simulation/world-beat.ts` (pure, `formatSimLanding` stamp — it stays in the app because the stamp bridges the story clock onto the chat lane's calendar); writer `writeWorldBeat` in `server/engine/sim-beats.ts` (fires from the sim-command route + admitted-NL-move seam); excluded from the narrator tail (`isWorldBeatMeta`); `MessageBubble` renders a muted system line
- **System prompt** — the public roster-selecting entry `server/engine/prompts/character-chat.ts` + its `character-chat/` composition and section owners (+ `prompts/chat-archivist.ts`, `prompts/chat-state.ts`, `prompts/chat-summary.ts`)
- **Life stage & minor fence** ([perception-gates.md](perception-gates.md)) — `contracts/world/life-stage.ts` (pure registry) + the identity hint and scoped `CONTENT_FRAMING` in `prompts/character-chat/single.ts` and `ensemble.ts`
- **Relationship block / band profiles** — `contracts/relationships/law.ts` (`composeRelationshipLaw`, band profiles, corners) + `contracts/relationships/bands.ts` (axes) + `contracts/relationships/history.ts` (samples/milestones)
- **RRF fusion (pure)** — `server/memory/fusion.ts` ([memory.md](../memory.md))
- **Scene image** — `server/images/character-scene.ts` ([images/pipelines/scene-images.md](../images/pipelines/scene-images.md)); queue + anchor + dedupe in `app/api/chats/[chatId]/scene/queue.ts` (`queueChatScene`)
- **Admin agent-reasoning experiment** — `lib/agent-reasoning.ts` + `server/ai/agent-reasoning.ts`; owner-admin API in `app/api/admin/agent-reasoning/[chatId]/route.ts`; selector in `components/chat/agent-reasoning-select.tsx`; attribution in `components/chat/chat-inspector-agent-health.tsx` ([agent-reasoning.md](agent-reasoning.md))
- **Admin inspector** — `app/api/admin/chat-inspector/*` (role-gated routes) + `components/chat/chat-inspector-{page,facts,episodes}.tsx` behind `/chat/[chatId]/inspector` (admin-gated)
- **Exchange traces** ([exchange-trace.md](exchange-trace.md)) — contract `contracts/turns/chat-exchange-trace.ts`, recorder `server/engine/chat-exchange-trace.ts`, read model `server/memory/chat-exchange-trace-log.ts`, panel `components/chat/chat-inspector-exchange-trace.tsx`, CLI `scripts/chat-trace.ts` (`pnpm trace:chat`)
- **Retrieval eval harness** — `scripts/eval/retrieval/` (`pnpm eval:retrieval` — never in `verify`; see its README)
- **UI — the conversation** — `components/chat/chat-conversation.tsx` (full-screen `/chat/[chatId]`, [ui/conversation.md](../ui/conversation.md)) + `components/chat/` (`chat-relationship-panel`, `chat-pickup-strip`, `chat-scene-moments`) + siblings in `components/characters/` (`chat-message`, `chat-scene-strip`, `chat-status`, `chat-state-tools`, `chat-scenario-modal`)
- **UI — editor Chat tab** — `components/characters/character-chat.tsx` — a summary surface only (Chat defaults + conversation list), never the transcript
