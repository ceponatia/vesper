import { and, desc, eq } from "drizzle-orm";
import { IMAGE_TARGET_ASPECT, imageModelProvider } from "@vesper/image-system/catalog";
import type { ImageProfileTask, ImageRenderReference, ResolvedImageProfile } from "@vesper/image-system";
import type { ImageRenderIntent } from "@vesper/image-system/server";
import type { DiagnosticSink } from "@/contracts/diagnostics";
import { characterChats, characters, db, imageLabExperiments, images } from "../db";
import { previewLabImage } from "./evaluation-image-system";
import {
  labFailure,
  renderAndStoreLabImage,
  planOutcome,
  readOwnedImageBytes,
  settleFailed,
  storeLabRender,
} from "./image-lab-render";
import { benchExecutionPolicy } from "./model-adapters";
import {
  type ImageLabExperimentRow,
  type ImageLabRunPayload,
  LAB_PROFILE_UNAVAILABLE,
  primaryChatCharacterId,
  ownedExperiment,
} from "./image-lab-store";
import { benchWorkflowProblem, loadImageCatalog, profileWorkflowProblem } from "./image-model-catalog";
import { visibleChatReference } from "./chat-reference-tracking";
import { claimLabWiroSubmission, cleanImportedLabWiroTask, labComparisonProfile, labComparisonSlug, recordLabWiroTask } from "./image-lab-wiro";
import { resolveImageProfileForTask } from "./model-profiles";

/**
 * The two baseline lanes — the ones that deliberately run the production lane's
 * own path, because a baseline compiled some other way would not be a baseline.
 */

// --- baselines -------------------------------------------------------------

/**
 * A baseline re-runs an ordinary lane's own CONFIGURATION so a later comparison
 * has a same-settings control to sit beside.
 *
 * Settings parity is achieved by construction rather than by copying numbers:
 * the same `resolveImageProfileForTask` call the lane makes, the same reference
 * choice, and the shared planner and transport — where the
 * profile's controls, prompt strategy, negative, aspect negotiation and
 * provider overrides are all compiled. Anything the lane sends, this sends,
 * because it is the same code compiling the same profile.
 *
 * ONE deliberate difference: the PROMPT is the admin's instruction, not the
 * lane's composed text. A variant prompt is built from a variant kind and an
 * age anchor; a scene prompt is composed by an agent out of live chat state,
 * meters and wardrobe. Reproducing either would drag the bench into the chat
 * pipeline and make the baseline's text depend on state that moved since. The
 * admin types the text both arms of a comparison share, which is what makes it
 * a comparison. Recorded as `finalPrompt` post-compile, so the record says what
 * was actually sent.
 *
 * Neither baseline enqueues the lane's own job type, and neither writes a
 * lane-visible asset: the output is a hidden `lab_output`, so no portrait
 * variant or chat scene ever appears from lab activity.
 */
export async function runBaseline(
  row: ImageLabExperimentRow,
  task: Extract<ImageProfileTask, "variant" | "scene">,
  sink?: DiagnosticSink,
): Promise<ImageLabRunPayload> {
  const comparison = task === "variant" ? labComparisonSlug(row) : null;
  const resolvedSubject = await resolveBaselineSubject(row, task, comparison, sink);
  if (!resolvedSubject.ok) return await settleFailed(row, resolvedSubject.code, resolvedSubject.message, sink);

  const subject = resolvedSubject.subject;
  const resolved = subject.profile;
  if (!resolved.model.forImageLab) {
    const columns = { profileId: resolved.profile.id, modelSlug: resolved.model.slug };
    return await settleFailed(
      row,
      LAB_PROFILE_UNAVAILABLE,
      `${resolved.model.slug} is disabled for Image Lab`,
      sink,
      { columns },
    );
  }
  const intent: ImageRenderIntent = {
    profile: resolved,
    prompt: row.instruction,
    references: subject.references,
    target: { aspectRatio: comparison ? null : IMAGE_TARGET_ASPECT },
    ...(comparison ? { policy: { references: "require_all" as const, providerInputs: "strict" as const } } : {}),
    // A baseline reproduces the lane's CONFIGURATION — its profile, model,
    // prompt strategy and controls — not the lane's patience. This is still an
    // admin-triggered bench render nobody is waiting on a chat for, and a
    // cold-start abort would cost the comparison its control arm for a reason
    // that says nothing about the configuration under test.
    executionPolicy: benchExecutionPolicy(resolved.model),
  };
  const columns = {
    profileId: comparison ? null : resolved.profile.id,
    modelSlug: resolved.model.slug,
  };
  // A baseline uses the lane's endpoint without adding a separate version pin.
  const prepared = await previewLabImage(row.id, intent, sink);
  if (!prepared.ok) {
    if (prepared.render) return await storeLabRender(row, prepared.render, { finalPrompt: row.instruction, columns, sink });
    return await settleFailed(row, LAB_PROFILE_UNAVAILABLE, (prepared.planRefusal ?? prepared.failure).message, sink);
  }

  const finalPrompt = prepared.plan.prompt;
  const columnsWithPrompt = { ...columns, finalPrompt };
  await db()
    .update(imageLabExperiments)
    .set(columnsWithPrompt)
    .where(and(eq(imageLabExperiments.id, row.id), eq(imageLabExperiments.ownerId, row.ownerId)));

  if (comparison && !(await claimLabWiroSubmission(row))) {
    return await settleFailed(row, LAB_PROFILE_UNAVAILABLE, "The Wiro comparison could not reserve its provider task.", sink);
  }

  const result = await renderAndStoreLabImage(row, {
    mode: "intent",
    prepared,
    ...(comparison ? { recordWiroTask: (token, taskId) => recordLabWiroTask(row, token, taskId, { sourceImageId: subject.references[0]?.sourceImageId, outcome: planOutcome(prepared.plan) }) } : {}),
  }, {
    finalPrompt,
    sourceImageId: subject.references[0]?.sourceImageId,
    columns: columnsWithPrompt,
    sink,
    // Recorded for baselines too — no recipe key, but the same "what was sent,
    // what was dropped" honesty, so the two arms of a comparison read alike.
    outcome: planOutcome(prepared.plan),
  });
  if (comparison && result.status === "succeeded") {
    const settled = await ownedExperiment(row.id, row.ownerId);
    if (settled) await cleanImportedLabWiroTask(settled);
  }
  return result;
}

interface BaselineSubject {
  profile: ResolvedImageProfile;
  references: ImageRenderReference[];
}

type BaselineSubjectResult = { ok: true; subject: BaselineSubject } | { ok: false; code: string; message: string };

/**
 * The resolved profile and references, or the message saying what is missing.
 *
 * The SUBJECT is resolved before the profile, deliberately. A baseline whose
 * character has no canonical avatar has nothing to re-run whatever the registry
 * offers, and resolving a profile for a subject that is not there would report
 * the registry's state as the reason a missing avatar failed.
 */
async function resolveBaselineSubject(
  row: ImageLabExperimentRow,
  task: Extract<ImageProfileTask, "variant" | "scene">,
  comparison: string | null,
  sink?: DiagnosticSink,
): Promise<BaselineSubjectResult> {
  const references = task === "scene" ? await sceneBaselineReferences(row) : await portraitBaselineReferences(row);
  if (references.length === 0) {
    return {
      ok: false,
      code: labFailure("input_missing"),
      message: "the lane's reference anchor could not be read for this subject",
    };
  }

  if (comparison) {
    const model = (await loadImageCatalog(sink)).find(({ slug }) => slug === comparison);
    if (!model) return { ok: false, code: LAB_PROFILE_UNAVAILABLE, message: "The comparison model is missing" };
    const problem = benchWorkflowProblem(model, "labComparison");
    if (problem) return { ok: false, code: LAB_PROFILE_UNAVAILABLE, message: problem };
    return { ok: true, subject: { profile: { model, profile: labComparisonProfile(model.id) }, references } };
  }

  const stored = task === "scene" ? await chatSceneSelection(row.chatId) : null;
  const profile = await resolveImageProfileForTask(task, stored, sink);
  if (!profile) {
    return { ok: false, code: LAB_PROFILE_UNAVAILABLE, message: `no image model profile is offered for ${task} renders` };
  }
  if (imageModelProvider(profile.model.slug) === "wiro") {
    const problem = profileWorkflowProblem(profile.model, profile.profile, "labBaseline");
    if (problem) return { ok: false, code: LAB_PROFILE_UNAVAILABLE, message: problem };
  }
  return { ok: true, subject: { profile, references } };
}

/**
 * The variant lane's reference choice: the character's ACCEPTED portrait, always
 * re-rolled from rather than chained off a previous edit. The bench measures the
 * identity the rest of the app renders, so it reads the identity source, not the
 * candidate in the portrait studio.
 */
async function portraitBaselineReferences(row: ImageLabExperimentRow): Promise<ImageRenderReference[]> {
  if (row.characterId === null) return [];
  const [character] = await db()
    .select({ acceptedAvatarImageId: characters.acceptedAvatarImageId })
    .from(characters)
    .where(and(eq(characters.id, row.characterId), eq(characters.ownerId, row.ownerId)))
    .limit(1);
  const acceptedImageId = character?.acceptedAvatarImageId ?? null;
  if (acceptedImageId === null) return [];
  const bytes = await readOwnedImageBytes(acceptedImageId, row.ownerId);
  if (!bytes) return [];
  return [{ role: "identity", required: true, buffer: bytes, sourceImageId: acceptedImageId }];
}

/**
 * The scene lane's reference choice: the chat's current look anchor, falling
 * back to the character's accepted portrait, plus the chat's place shot when one
 * exists — the same `chat_look` → avatar → `+ chat_place` ladder
 * `renderCharacterSceneImage` climbs.
 *
 * ONE simplification, and it is worth stating: the lane additionally requires
 * the look's cache KEY to match the chat's current wardrobe state, and the bench
 * has no wardrobe state to derive a key from. So it anchors on the newest look
 * the chat actually holds — the same image the lane uses whenever the wardrobe
 * has not moved since, and an honestly-labelled anchor when it has.
 */
async function sceneBaselineReferences(row: ImageLabExperimentRow): Promise<ImageRenderReference[]> {
  if (row.chatId === null) return [];
  const references: ImageRenderReference[] = [];

  const look = await newestChatAsset(row.chatId, row.ownerId, "chat_look");
  const anchorId = look ?? (await baselineChatAvatarId(row));
  if (!anchorId) return [];
  const anchor = await readOwnedImageBytes(anchorId, row.ownerId);
  if (!anchor) return [];
  references.push({ role: "identity", required: true, buffer: anchor, sourceImageId: anchorId });

  const place = await newestChatAsset(row.chatId, row.ownerId, "chat_place");
  if (place) {
    const bytes = await readOwnedImageBytes(place, row.ownerId);
    if (bytes) references.push({ role: "location", buffer: bytes, sourceImageId: place });
  }
  return references;
}

/**
 * The character a scene baseline is about: the experiment's, else the chat's
 * first — and their ACCEPTED portrait, the same identity source the chat lane
 * anchors on.
 */
async function baselineChatAvatarId(row: ImageLabExperimentRow): Promise<string | null> {
  const characterId = row.characterId ?? (row.chatId === null ? null : await primaryChatCharacterId(row.chatId));
  if (!characterId) return null;
  const [character] = await db()
    .select({ acceptedAvatarImageId: characters.acceptedAvatarImageId })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.ownerId, row.ownerId)))
    .limit(1);
  return character?.acceptedAvatarImageId ?? null;
}



/** The chat's stored scene-model pick, resolved by the profile registry exactly as the lane resolves it. */
async function chatSceneSelection(chatId: string | null): Promise<string | null> {
  if (chatId === null) return null;
  const [chat] = await db()
    .select({ sceneModel: characterChats.sceneModel })
    .from(characterChats)
    .where(eq(characterChats.id, chatId))
    .limit(1);
  return chat?.sceneModel ?? null;
}

async function newestChatAsset(
  chatId: string,
  ownerId: string,
  kind: "chat_look" | "chat_place",
): Promise<string | null> {
  const [row] = await db()
    .select({ id: images.id })
    .from(images)
    .where(
      and(eq(images.chatId, chatId), eq(images.ownerId, ownerId), eq(images.kind, kind), eq(images.status, "ready"), visibleChatReference()),
    )
    .orderBy(desc(images.createdAt))
    .limit(1);
  return row?.id ?? null;
}
