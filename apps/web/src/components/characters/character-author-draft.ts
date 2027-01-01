import { z } from "zod";
import { characterProfileObjectSchema, scheduleEntrySchema } from "@/contracts";
import { characterDraftSchema, type CharacterDetail, type CharacterDraft } from "@/lib/client/api";
import { resolveChatModelId } from "@/lib/narrative-models";
import { applyCharacterProposal, proposalConflicts, type CharacterProposal, type ProposalChoices } from "@/lib/character-proposals";

// The domain profile intentionally drops invalid rhythm rows. Browser recovery
// must retain rows between keystrokes, including a temporarily cleared field on
// an existing row. This schema only parses local editor state; API responses
// and persisted profiles continue to use characterDraftSchema.
export const UNSPECIFIED_SCHEDULE_MINUTE = -1;
const editorScheduleMinuteSchema = z.number().int().min(UNSPECIFIED_SCHEDULE_MINUTE).max(1439);
const editorScheduleEntrySchema = scheduleEntrySchema.extend({
  startMinute: editorScheduleMinuteSchema,
  endMinute: editorScheduleMinuteSchema,
  activity: z.string(),
  locationName: z.string(),
});
export const characterEditorDraftSchema = characterDraftSchema.extend({
  profile: characterProfileObjectSchema.extend({
    schedule: z.array(editorScheduleEntrySchema.nullable().catch(null)).catch([]).default([])
      .transform((entries) => entries.filter((entry): entry is z.infer<typeof editorScheduleEntrySchema> => entry !== null)),
  }),
});
export const characterAuthorSnapshotSchema = z.object({ draft: characterEditorDraftSchema, chatModel: z.string() });
export type CharacterAuthorSnapshot = z.infer<typeof characterAuthorSnapshotSchema>;
export const characterAuthorRecoverySchema = z.object({
  base: characterAuthorSnapshotSchema,
  authored: characterAuthorSnapshotSchema,
  serverUpdatedAt: z.string().nullable(),
}).nullable();
export type CharacterAuthorRecovery = NonNullable<z.infer<typeof characterAuthorRecoverySchema>>;
export const emptyAuthorRecovery = () => null;
/** Object key order is not an edit (e.g. PATCH parsing moves a newly added
 * optional Voice field). Arrays keep their order: the first outfit is the
 * default, and reordering an author's entries is real content. */
function snapshotJson(snapshot: CharacterAuthorSnapshot): string {
  return JSON.stringify(snapshot, (_key: string, value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}
export const sameAuthorSnapshot = (a: CharacterAuthorSnapshot, b: CharacterAuthorSnapshot) =>
  a === b || snapshotJson(a) === snapshotJson(b);
export const hasUnfinishedRhythm = (draft: CharacterDraft): boolean =>
  draft.profile.schedule.some((row) =>
    row.startMinute === UNSPECIFIED_SCHEDULE_MINUTE || row.endMinute === UNSPECIFIED_SCHEDULE_MINUTE
    || !row.activity.trim() || !row.locationName.trim());

/** Keep a valid saved rhythm as a unit until every edited row is complete.
 * Rows have no stable ids, so matching an incomplete row by position could
 * mistake a removal or reordering for deletion of a different saved row. */
export function projectAuthorSnapshotForSave(editor: CharacterAuthorSnapshot, saved: CharacterAuthorSnapshot): CharacterAuthorSnapshot {
  if (!hasUnfinishedRhythm(editor.draft)) return editor;
  return { ...editor, draft: { ...editor.draft, profile: { ...editor.draft.profile, schedule: saved.draft.profile.schedule } } };
}
export function authorSnapshotFromDetail(detail: CharacterDetail): CharacterAuthorSnapshot {
  return { draft: characterDraftSchema.parse({ name: detail.name, tags: detail.tags, profile: detail.profile }), chatModel: resolveChatModelId(detail.chatModel) };
}
export function authorRecoveryDisposition(server: CharacterAuthorSnapshot, _updatedAt: string | null, recovery: CharacterAuthorRecovery): "acknowledged" | "resume" | "review" {
  if (sameAuthorSnapshot(server, recovery.authored)) return "acknowledged";
  return sameAuthorSnapshot(server, recovery.base) ? "resume" : "review";
}
export function authorRecoveryProposal(recovery: CharacterAuthorRecovery): CharacterProposal {
  return { id: "author-recovery", label: "Review recovered edits", base: recovery.base.draft, proposed: recovery.authored.draft, undo: false };
}
export function authorModelConflict(current: CharacterAuthorSnapshot, recovery: CharacterAuthorRecovery): boolean {
  return recovery.authored.chatModel !== recovery.base.chatModel && current.chatModel !== recovery.base.chatModel && current.chatModel !== recovery.authored.chatModel;
}
export function rebaseAuthorRecovery(current: CharacterAuthorSnapshot, recovery: CharacterAuthorRecovery, choices: ProposalChoices = {}, modelChoice?: "current" | "proposed"): CharacterAuthorSnapshot | null {
  if (authorModelConflict(current, recovery) && !modelChoice) return null;
  const applied = applyCharacterProposal(current.draft, authorRecoveryProposal(recovery), choices, "recovery");
  if (applied.unresolved.length) return null;
  const chatModel = modelChoice === "current" || recovery.authored.chatModel === recovery.base.chatModel ? current.chatModel : recovery.authored.chatModel;
  return { draft: { ...applied.draft, profile: { ...applied.draft.profile, creationBrief: current.draft.profile.creationBrief || recovery.authored.draft.profile.creationBrief } }, chatModel };
}

/** A server acknowledgment owns only its returned differences. Newer author edits
 * survive; materialized ids join the same surviving outfit rather than replacing it. */
export function reconcileCharacterSave(latest: CharacterDraft, sent: CharacterDraft, saved: CharacterDraft, materialized: readonly { index: number; itemId: string }[] = []): CharacterDraft {
  const acknowledgment: CharacterProposal = { id: "save-ack", label: "Saved values", base: sent, proposed: saved, undo: false };
  const choices = Object.fromEntries(proposalConflicts(latest, acknowledgment).map((change) => [change.key, "current" as const]));
  const merged = applyCharacterProposal(latest, acknowledgment, choices).draft;
  const reconciled = { ...merged, profile: { ...merged.profile, creationBrief: latest.profile.creationBrief || sent.profile.creationBrief || saved.profile.creationBrief } };
  if (!sent.suggestedItems.length) return reconciled;
  // Exact multiset subtraction retains new suggestions and edited versions of sent rows.
  const counts = new Map<string, number>();
  for (const item of sent.suggestedItems) { const key = JSON.stringify(item); counts.set(key, (counts.get(key) ?? 0) + 1); }
  const retained = new Set<number>();
  const unmatched = new Set(sent.suggestedItems.map((_, index) => index));
  const suggestedItems = latest.suggestedItems.filter((item) => {
    const key = JSON.stringify(item);
    const count = counts.get(key) ?? 0;
    if (!count) return true;
    counts.set(key, count - 1);
    const index = [...unmatched].find((index) => JSON.stringify(sent.suggestedItems[index]) === key);
    if (index !== undefined) { retained.add(index); unmatched.delete(index); }
    return false;
  });
  const sentOutfit = sent.profile.outfits[0];
  const savedOutfit = saved.profile.outfits[0];
  const keptIds = new Set(materialized.filter((item) => retained.has(item.index)).map((item) => item.itemId));
  const discardedIds = new Set(materialized.filter((item) => !retained.has(item.index)).map((item) => item.itemId));
  const added = savedOutfit?.items.filter((id) => !sentOutfit?.items.includes(id)
    && (materialized.length ? !discardedIds.has(id) || keptIds.has(id) : retained.size === sent.suggestedItems.length)) ?? [];
  let outfits = latest.profile.outfits;
  if (savedOutfit && added.length) {
    const targetId = sentOutfit?.id ?? savedOutfit.id;
    const target = outfits.find((outfit) => outfit.id === targetId);
    if (target) outfits = outfits.map((outfit) => outfit.id === targetId ? { ...outfit, items: [...new Set([...outfit.items, ...added])] } : outfit);
    else if (!sentOutfit) outfits = [...outfits, { ...savedOutfit, items: added }];
    // A preset explicitly removed during the save is not resurrected.
  }
  return { ...reconciled, suggestedItems, profile: { ...reconciled.profile, outfits } };
}
