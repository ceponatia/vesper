"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CHARACTER_CREATION_BRIEF_MAX, VISUAL_IMAGE_AGE_ATTRIBUTE_ID, type Diagnostic } from "@/contracts";
import { characterEditorTabs, characterSections, type CharacterEditorTab, type CharacterSheetScope } from "@/lib/character-scopes";
import { charactersApi } from "@/lib/client/api";
import { useSession } from "@/components/auth/auth-client";
import { useAsyncData } from "@/components/hooks/use-async";
import { useAutosave } from "@/components/hooks/use-autosave";
import { PageContainer } from "@/components/shell/app-shell";
import { ActionMenu } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog } from "@/components/ui/dialog";
import { EntityImage } from "@/components/ui/entity-image";
import { ErrorState } from "@/components/ui/error-state";
import { Field } from "@/components/ui/field";
import { SaveBar } from "@/components/ui/save-bar";
import { Skeleton, SkeletonText } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { CharacterEditor } from "./character-editor";
import { withCreationBrief } from "./character-brief";
import { CharacterProposalReview } from "./character-proposal-review";
import { characterReviewStateSchema, emptyCharacterReview, proposalChanges, reconcileMaterializedUndo } from "@/lib/character-proposals";
import { CharacterAuthorRecoveryNotice } from "./character-author-recovery";
import { useCharacterAuthorDraft } from "./use-character-author-draft";
import { CharacterGenerationStatus, characterGenerationIssue } from "./character-generation-status";
import { CharacterNotifications } from "./character-notifications";
import { isFirstForgeAutoAccept, receiveGenerationReview } from "./character-generation-record";
import { useCharacterGeneration } from "./use-character-generation";
import { useCharacterDraftStorage } from "./use-character-draft-storage";

export function CharacterEditPage({ characterId }: { characterId: string }) {
  const session = useSession();
  const ownerId = session.data?.user.id;
  if (!ownerId) return <PageContainer><SkeletonText lines={6} /></PageContainer>;
  // Param navigation and account changes remount every draft, queue and async guard.
  return <CharacterEditSession key={`${ownerId}:${characterId}`} characterId={characterId} ownerId={ownerId} />;
}

function CharacterEditSession({ characterId, ownerId }: { characterId: string; ownerId: string }) {
  const router = useRouter();
  const toast = useToast();
  const detail = useAsyncData(() => charactersApi.get(characterId), [characterId]);
  const [preparing, setPreparing] = useState<"create" | "fill" | "redraft" | "portrait" | null>(null);
  const busyRef = useRef(false);
  const [preparingScope, setPreparingScope] = useState<CharacterSheetScope | null>(null);
  const [tab, setTab] = useState<CharacterEditorTab>("profile");
  const editor = useRef<HTMLDivElement>(null);
  const [forgeOpen, setForgeOpen] = useState(false);
  const forgeFormId = useId();
  const forgeTrigger = useRef<HTMLButtonElement | null>(null);
  const [originalBriefOpen, setOriginalBriefOpen] = useState(false);
  const briefTrigger = useRef<HTMLElement | null>(null);
  const [briefPrompt, setBriefPrompt] = useState("");
  const briefPrefilled = useRef(false);
  const [forgeDiagnostics, setForgeDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const alive = useRef(true);
  const reviewStore = useCharacterDraftStorage(`vesper:character-review:${ownerId}:${characterId}`, characterReviewStateSchema, emptyCharacterReview);
  const author = useCharacterAuthorDraft(characterId, ownerId, detail.data ?? null, (sent, saved, diagnostics) => {
    reviewStore.update((review) => reconcileMaterializedUndo(review, sent, saved.profile));
    if (alive.current) { setForgeDiagnostics(diagnostics); detail.reload({ silent: true }); }
  });
  const { draft, chatModel, dirty, saving, save, changeDraft, changeChatModel } = author;
  const pendingProposalCount = reviewStore.data.pending.length;
  const referencePlanKey = JSON.stringify(
    detail.data?.profile.attributes.find((value) => value.id === VISUAL_IMAGE_AGE_ATTRIBUTE_ID)?.value ?? null,
  );

  useEffect(() => {
    alive.current = true;
    const params = new URLSearchParams(window.location.search);
    const requestedTab = params.get("tab");
    const requestedForge = params.get("forge") === "1";
    if (characterEditorTabs.some((id) => id === requestedTab) || requestedForge) {
      void Promise.resolve().then(() => {
        if (!alive.current) return;
        if (characterEditorTabs.some((id) => id === requestedTab)) setTab(requestedTab as CharacterEditorTab);
        if (requestedForge) setForgeOpen(true);
      });
    }
    return () => { alive.current = false; };
  }, []);

  const generation = useCharacterGeneration(ownerId, { kind: "character", id: characterId }, reviewStore.ready, reviewStore.conflict || author.blocked, reviewStore.data, async (record, actions) => {
    if (reviewStore.isBlocked() || author.isBlocked() || record.ownerId !== ownerId || record.target.id !== characterId || !record.result) return false;
    const result = record.result;
    const firstReceipt = !reviewStore.current.current.pending.some((item) => item.sourceRunId === record.id || item.id === record.id)
      && !reviewStore.current.current.handledIds?.includes(record.id);
    const changes = proposalChanges({ id: record.id, label: record.label, base: record.base, proposed: result.proposed, undo: false });
    if (isFirstForgeAutoAccept(record, firstReceipt, changes)) {
      const source = record.source;
      // Flush any edit typed while the run was in flight first. A real flush
      // advances the authoring revision past the run's source revision, which
      // fails the match below and falls through to ordinary review instead of
      // silently discarding what the author just typed; a no-op flush leaves
      // it unchanged.
      const prepared = await author.prepareAction();
      if (prepared && prepared.authoringRevision === source.authoringRevision) {
        const accepted = await actions.decide(
          { sourceRunId: record.id, proposalRevision: record.proposal.revision },
          "accept",
          {},
          { expectedAuthoringRevision: prepared.authoringRevision },
        );
        if (accepted) {
          setForgeDiagnostics(result.diagnostics);
          reviewStore.update((review) => receiveGenerationReview(review, accepted.run));
          await author.refreshServer();
          detail.reload({ silent: true });
          await reviewStore.flush();
          return reviewStore.isPersisted();
        }
      }
      // An unsaved edit advanced the revision, the flush failed, or the
      // accept was refused (e.g. the character changed underneath this run)
      // — fall through and leave it as an ordinary pending proposal below.
    }
    let projected = record;
    if (record.proposal.status === "unresolved" && changes.length === 0) {
      const current = await charactersApi.get(characterId);
      if (!current.ok) return false;
      const rejected = await actions.decide(
        { sourceRunId: record.id, proposalRevision: record.proposal.revision },
        "reject",
        {},
        { expectedAuthoringRevision: current.data.authoringRevision },
      );
      if (!rejected) return false;
      projected = rejected.run;
    }
    setForgeDiagnostics(result.diagnostics);
    reviewStore.update((review) => receiveGenerationReview(review, projected));
    if (firstReceipt && changes.length === 0 && !characterGenerationIssue(record)) {
      toast.push({
        title: result.portrait?.outcome === "supported_match" ? "Portrait and sheet agree" : "No changes suggested",
        tone: "success",
      });
    }
    if (projected.proposal.status === "accepted" || projected.proposal.status === "undone") {
      await author.refreshServer();
      detail.reload({ silent: true });
    }
    await reviewStore.flush();
    return reviewStore.isPersisted();
  });
  const busy = preparing ?? generation.active?.operation ?? null;
  const scopeBusy = preparingScope ?? generation.active?.scope ?? null;
  const generate = async (mode: "create" | "fill" | "redraft" | "portrait", scope?: CharacterSheetScope, submittedBrief?: string) => {
    const currentDraft = author.current.current?.draft;
    if (!currentDraft || busyRef.current || generation.isRunning() || !reviewStore.ready || author.isBlocked() || reviewStore.isBlocked()) return;
    const prompt = submittedBrief?.trim() ?? "";
    if (mode === "create" && !prompt) return;
    busyRef.current = true;
    setPreparing(mode); setPreparingScope(scope ?? null);
    try {
      // Full Forge uses the modal input for this run. The server retains the
      // original brief as provenance; only an accepted first run may set it.
      if (mode !== "create") {
        const withBrief = withCreationBrief(currentDraft);
        if (withBrief !== currentDraft) changeDraft(withBrief);
      }
      const displayedPortraitId = mode === "portrait" ? detail.data?.avatarImageId ?? null : null;
      if (mode === "portrait" && pendingProposalCount > 0) {
        toast.push({ title: "Review character suggestions first", description: "Portrait completion uses only accepted, saved details.", tone: "error" });
        return;
      }
      const prepared = await author.prepareAction();
      if (!prepared || !alive.current) return;
      if (mode === "portrait" && !displayedPortraitId) {
        toast.push({ title: "Portrait unavailable", description: "Generate or upload a portrait first.", tone: "error" });
        return;
      }
      if (mode === "create") {
        return await generation.start({
          operation: "create", scope: null, label: "forged character", base: prepared.draft,
          creationStart: { draft: prepared.draft, prompt, initialPreview: false, useSubmittedBrief: true },
          source: { authoringRevision: prepared.authoringRevision, imageId: null },
        });
      }
      const base = prepared.draft;
      const section = scope ? characterSections[scope].label : "character";
      return await generation.start({ operation: mode, scope: scope ?? null, base: structuredClone(base), creationStart: null,
        source: { authoringRevision: prepared.authoringRevision, imageId: mode === "portrait" ? displayedPortraitId : null },
        label: mode === "portrait" ? "portrait changes" : mode === "fill" ? `missing ${section} details` : `${section} rewrite` });
    } finally { if (alive.current) { busyRef.current = false; setPreparing(null); setPreparingScope(null); } }
  };

  // Nice-to-have: prefill the brief textarea from the most recent failed or
  // rejected Forge, once, so a retry after a bad first attempt isn't blank.
  useEffect(() => {
    if (briefPrefilled.current || draft?.profile.creationBrief) return;
    const retry = generation.records.find((record) => record.operation === "create"
      && (record.status === "failed" || record.proposal.status === "rejected")
      && record.creationStart?.prompt.trim());
    if (!retry?.creationStart) return;
    briefPrefilled.current = true;
    const prompt = retry.creationStart.prompt;
    void Promise.resolve().then(() => { if (alive.current) setBriefPrompt((current) => current || prompt); });
  }, [generation.records, draft?.profile.creationBrief]);

  const closeForge = () => {
    setForgeOpen(false);
    forgeTrigger.current?.focus();
  };
  const publish = async () => {
    if (busyRef.current || generation.isRunning() || author.isBlocked()) return;
    busyRef.current = true;
    setPublishing(true);
    try {
      const prepared = await author.prepareAction();
      // The click belongs to this saved character even if the editor unmounts
      // during the save. Only the UI acknowledgment requires a live editor.
      if (!prepared) return;
      const result = await charactersApi.publish(characterId, prepared.authoringRevision);
      if (!alive.current) return;
      if (result.ok) toast.push({ title: "Character published", tone: "success" });
      else toast.push({ title: "Publish failed", description: result.error.message, tone: "error" });
    } finally {
      busyRef.current = false;
      if (alive.current) setPublishing(false);
    }
  };

  const clone = async () => {
    if (cloning || author.isBlocked()) return;
    if (!(await save()) || !alive.current) return;
    setCloning(true);
    const result = await charactersApi.clone(characterId);
    if (!alive.current) return;
    setCloning(false);
    if (result.ok) { toast.push({ title: "Character duplicated", tone: "success" }); router.push(`/characters/${result.data.id}`); }
    else toast.push({ title: "Duplicate failed", description: result.error.message, tone: "error" });
  };
  const autosaveSignal = useMemo(() => ({ draft, chatModel }), [draft, chatModel]);
  const autosave = useAutosave({ enabled: (detail.data?.mine ?? false) && !author.blocked && author.canAutosave, dirty, saving, save: () => save({ silent: true }), signal: autosaveSignal });
  const remove = async () => {
    setDeleting(true);
    await author.settled();
    const result = await charactersApi.remove(characterId);
    if (!alive.current) return;
    setDeleting(false);
    if (result.ok) { toast.push({ title: "Character deleted" }); router.push("/characters"); }
    else { toast.push({ title: "Delete failed", description: result.error.message, tone: "error" }); setConfirmDelete(false); }
  };

  if (detail.loading && !draft) {
    return (
      <PageContainer>
        <Skeleton className="mb-6 h-8 w-64" />
        <SkeletonText lines={6} />
      </PageContainer>
    );
  }

  if (detail.error && !draft) {
    return (
      <PageContainer>
        <ErrorState error={detail.error} onRetry={() => detail.reload()} />
      </PageContainer>
    );
  }

  if (!draft) return null;

  // Someone else's public character: read-only preview + duplicate CTA (the
  // item/location slice-6 pattern). The live editor once rendered here and
  // every autosave 404'd server-side ("character not found" toasts) — the
  // owner-scoped PATCH was always going to reject it.
  if (detail.data && !detail.data.mine) {
    const profile = detail.data.profile;
    return (
      <PageContainer>
        <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <h1 className="prose-display min-w-0 truncate text-2xl">{detail.data.name || "Untitled character"}</h1>
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => router.push(`/chat?new=${characterId}`)}>Chat</Button>
            <Button variant="primary" busy={cloning} disabled={author.blocked} onClick={() => void clone()}>
              Duplicate to my library
            </Button>
          </div>
        </div>
        <div className="flex flex-col gap-4 rounded-card border border-ink-700 bg-ink-850 p-4 text-sm text-paper-300 sm:flex-row">
          <EntityImage
            imageId={detail.data.avatarImageId}
            name={detail.data.name}
            className="h-44 w-32 shrink-0 rounded-md"
          />
          <div className="flex min-w-0 flex-col gap-3">
            <p className="text-paper-400">
              Someone else&apos;s public character — duplicate it to edit your own copy, or start a chat as-is.
            </p>
            {detail.data.tags.length ? <p className="text-xs text-paper-500">{detail.data.tags.join(" · ")}</p> : null}
            {profile.age ? <p className="text-xs text-paper-500">Age: {profile.age}</p> : null}
            {profile.bio ? <p>{profile.bio}</p> : null}
            {profile.personality ? <p className="text-paper-400">{profile.personality}</p> : null}
          </div>
        </div>
      </PageContainer>
    );
  }

  const characterActions = (
    <ActionMenu
      label=""
      ariaLabel="Character actions"
      items={[
        ...(draft.profile.creationBrief ? [{
          label: "View original brief",
          hasPopup: "dialog" as const,
          onSelect: () => {
            briefTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            setOriginalBriefOpen(true);
          },
        }] : []),
        {
          label: "Duplicate",
          onSelect: () => void clone(),
          busy: cloning,
          disabled: busy !== null || author.blocked,
        },
        { label: "Delete character", onSelect: () => setConfirmDelete(true), danger: true },
      ]}
    />
  );
  const closeOriginalBrief = () => {
    setOriginalBriefOpen(false);
    briefTrigger.current?.focus();
  };

  return (
    <PageContainer>
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <h1 className="prose-display min-w-0 truncate text-2xl">{draft.name || "Untitled character"}</h1>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {characterActions}
          <CharacterNotifications
            ownerId={ownerId}
            characterId={characterId}
            records={generation.records}
            generationBlocked={busy !== null || author.blocked || !reviewStore.ready || reviewStore.conflict}
            generationUnavailable={generation.unavailable}
            onForgeRefresh={generation.refresh}
            onForgeRetry={generation.retry}
            onForgeDismiss={generation.dismiss}
            onMediaRetry={() => {
              setTab("portrait");
              editor.current?.focus();
            }}
          />
        </div>
      </div>
      {reviewStore.notice ? <p role="status" className="mb-3 text-sm text-warning">{reviewStore.notice}</p> : null}
      {reviewStore.conflict || reviewStore.recoveries.length ? <div className="mb-3 flex flex-wrap gap-2"><Button onClick={() => reviewStore.resume()}>Resume saved review</Button>{reviewStore.recoveries.map((copy) => <Button key={copy.key} onClick={() => reviewStore.resume(copy.key)}>Recover review from {copy.label}</Button>)}</div> : null}
      {author.storage.notice ? <p role="status" className="mb-3 text-sm text-warning">{author.storage.notice}</p> : null}
      {author.storage.conflict || author.storage.recoveries.length ? <div className="mb-3 flex flex-wrap gap-2">
        <Button disabled={saving} onClick={() => void author.resumeBrowser()}>Resume latest browser edits</Button>
        {author.storage.recoveries.map((copy) => <Button key={copy.key} disabled={saving} onClick={() => void author.resumeBrowser(copy.key)}>Recover edits from {copy.label}</Button>)}
        <Button disabled={saving} onClick={() => void author.resetToServer()}>Use saved character</Button>
      </div> : null}
      {author.recovery ? <CharacterAuthorRecoveryNotice key={author.recovery.id} recovery={author.recovery} disabled={saving || author.storage.conflict} onRestore={author.resolveRecovery} onDiscard={() => void author.discardRecovery()} /> : null}
      <CharacterGenerationStatus active={generation.active} />
      {draft.profile.creationBrief ? <Dialog open={originalBriefOpen} onClose={closeOriginalBrief} title="Original brief" size="lg"
        footer={<Button onClick={closeOriginalBrief}>Close</Button>}>
        <Field label="Original brief (read only)">
          {(id) => <Textarea id={id} rows={5} value={draft.profile.creationBrief} readOnly />}
        </Field>
      </Dialog> : null}
      <Dialog open={forgeOpen} onClose={() => { if (!busyRef.current) closeForge(); }} title="Forge" size="lg"
        footer={<>
          <Button disabled={preparing === "create"} onClick={closeForge}>Cancel</Button>
          <Button type="submit" form={forgeFormId} variant="primary" busy={preparing === "create"}
            disabled={!briefPrompt.trim() || busy !== null || publishing || author.blocked || !reviewStore.ready || reviewStore.conflict}>
            Submit
          </Button>
        </>}>
        <form id={forgeFormId} onSubmit={(event) => {
          event.preventDefault();
          void generate("create", undefined, briefPrompt).then((started) => { if (started && alive.current) closeForge(); });
        }}>
          <Field label="Creation brief">
            {(id) => <Textarea id={id} rows={5} maxLength={CHARACTER_CREATION_BRIEF_MAX}
              value={briefPrompt} readOnly={preparing === "create"} onChange={(event) => setBriefPrompt(event.target.value)} />}
          </Field>
        </form>
      </Dialog>
      <CharacterProposalReview draft={draft} review={reviewStore.data} onReviewChange={reviewStore.update} onChange={changeDraft}
        onDecision={async (proposal, action, choices) => {
          let expectedAuthoringRevision: number | undefined;
          if (action === "accept" || action === "reject" || action === "undo") {
            const prepared = await author.prepareAction();
            if (!prepared) return null;
            expectedAuthoringRevision = prepared.authoringRevision;
          }
          const decided = await generation.decide(proposal, action, choices, {
            ...(expectedAuthoringRevision === undefined ? {} : { expectedAuthoringRevision }),
          });
          if (!decided) {
            toast.push({ title: "Review changed", description: "The saved character or proposal changed. Review the latest values and try again.", tone: "error" });
            await author.refreshServer();
            return null;
          }
          if (action === "accept" || action === "undo") {
            await author.refreshServer();
            detail.reload({ silent: true });
          }
          return { applyLocally: false, appliedDraft: null, undo: decided.run.proposal.undo };
        }}
        disabled={!reviewStore.ready || reviewStore.conflict || author.blocked} isBlocked={() => reviewStore.isBlocked() || author.isBlocked()} />
      <div ref={editor} role="region" aria-label="Character editor" tabIndex={-1} onBlur={autosave.onBlur}>
      <fieldset disabled={author.blocked} className="min-w-0">
      <CharacterEditor
        draft={draft}
        onChange={changeDraft}
        tab={tab}
        onTabChange={setTab}
        characterId={characterId}
        avatarImageId={detail.data?.avatarImageId ?? null}
        referencePlanKey={referencePlanKey}
        {...(detail.data ? { acceptance: detail.data.acceptance } : {})}
        onAvatarChanged={() => { void author.refreshServer(); detail.reload({ silent: true }); }}
        chatModel={chatModel}
        onChatModelChange={changeChatModel}
        onRedraft={(scope) => void generate("redraft", scope)}
        redrafting={busy === "redraft" ? scopeBusy : null}
        onComplete={(scope) => void generate("fill", scope)}
        completing={busy === "fill" ? scopeBusy : null}
        onForge={(trigger) => {
          forgeTrigger.current = trigger;
          const previous = generation.records.find((record) => record.operation === "create"
            && (record.status === "failed" || record.proposal.status === "rejected")
            && record.creationStart?.prompt.trim());
          setBriefPrompt(previous?.creationStart?.prompt ?? draft.profile.creationBrief);
          setForgeOpen(true);
        }}
        forging={busy === "create"}
        generationDisabled={publishing || busy !== null || !reviewStore.ready || reviewStore.conflict || author.blocked}
        pendingProposalCount={pendingProposalCount}
        preparePortraitGeneration={author.prepareAction}
        onPortraitAttributes={() => void generate("portrait")}
        derivingPortrait={busy === "portrait"}
        diagnostics={forgeDiagnostics}
      />
      </fieldset>
      </div>
      <SaveBar
        dirty={dirty}
        saving={saving}
        disabled={author.blocked}
        status={author.blocked ? "Resolve recovered edits to save"
          : author.unfinishedRhythm ? author.storage.notice
            ? "An unfinished schedule row is not saved. Keep this page open until browser storage returns or complete the row."
            : saving ? "Saving complete changes; an unfinished schedule row stays in this browser"
              : "An unfinished schedule row stays in this browser until completed"
            : undefined}
        onSave={() => { if (!author.isBlocked()) void save(); }}
        trailing={<Button onClick={() => void publish()} busy={publishing} disabled={author.blocked || busy !== null}>Publish</Button>}
      />
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={remove}
        title="Delete this character?"
        busy={deleting}
      >
        This removes {draft.name || "the character"} from your library. Sessions keep their own snapshots.
      </ConfirmDialog>
    </PageContainer>
  );
}
