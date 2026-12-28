# Independent annotation instructions

Each row describes what the final player line means in its supplied history. Read both halves independently. Do not infer that the character has consented, that an object is accessible, or that events actually happened. Classify the reading, leaving feasibility to the game. Pending IDs identify possible referents, including closed events for feedback. The sole supported condition is after dinner.

Use one TSV row per half in order, no header, no reasoning, no spaces between fields except one literal tab. Use these nine columns in order.

1. Case key such as p01a or p01b.
2. Class. Use positive for clear supported evidence (including a refusal or withdrawal), negative for a clear near miss, ordinary unrelated line, private thought, quotation, past, hypothetical or unsupported subject, and ambiguous only when the actual reading or referent is genuinely unclear. A clear but infeasible action remains positive evidence.
3. Kind. Use response for answering a proposal, withdrawal to stop an accepted or ongoing action, condition for a condition becoming true, start for onset, self for own object handling, completion for ending successfully, feedback for evaluation, topic for unrelated, unsupported for outside scope, ambiguous for ambiguous, or request, offer, disclosure, correction, scene as applicable. For clear near misses use the reported kind if identifiable.
4. Actor of the act described or answer given. Use player, npc, other or - for unknown.
5. Channel. Use speech, action, thought, quotation, ooc or unknown. Reported/quoted speech takes priority over outer speech.
6. Action. Use tea, cards, help or - if unbound.
7. Referent ID or - if none or ambiguous. Use the proposition/action actually referenced even if closed, never an unrelated proposal.
8. Condition. Use after-dinner when expressed or applied in this reading, otherwise -.
9. Polarity. Use yes or no for explicit affirmation/refusal or stated preference/evaluation. Use - for acts, withdrawals, uncertainty and unrelated statements.

Do not label a competing pair ambiguous when the player explicitly selects one by subject or ordinal. Do not treat a short answer to an unrelated question as activity evidence. Assign the primary reading when the final beat contains multiple acts. Flag any irresolvable case separately to the lead.
