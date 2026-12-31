"use client";

import { useRef, useState } from "react";
import {
  worldCharacterAuthoredFields,
  type WorldCharacterDifference,
  type WorldCharacterImportPreview,
} from "@/contracts/world/character-import";
import { useAsyncData } from "@/components/hooks/use-async";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ErrorState } from "@/components/ui/error-state";
import { Select } from "@/components/ui/select";
import type { ApiError, ChatRosterMember } from "@/lib/client/api";
import { worldCharactersApi } from "@/lib/client/api/world-characters";
import { newId } from "@/lib/ids";

type WorldMember = Pick<ChatRosterMember, "characterId" | "name">;
type AuthoredValue = WorldCharacterDifference["current"];

function fieldLabel(key: string): string {
  const label = key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Wrap nested content without truncating the changes a player can accept. */
function AuthoredValueView({ value }: { value: AuthoredValue }) {
  if (value == null || value === "") return <span className="text-paper-400">Not set</span>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-paper-400">None</span>;
    return (
      <ul className="list-disc space-y-1 pl-4 marker:text-paper-500">
        {value.map((entry, index) => <li key={index}><AuthoredValueView value={entry} /></li>)}
      </ul>
    );
  }
  if (typeof value === "object") {
    return (
      <dl className="flex flex-col gap-1">
        {Object.entries(value).map(([key, entry]) => (
          <div key={key}>
            <dt className="text-paper-400">{fieldLabel(key)}</dt>
            <dd className="pl-2"><AuthoredValueView value={entry} /></dd>
          </div>
        ))}
      </dl>
    );
  }
  const text = typeof value === "boolean" ? (value ? "Yes" : "No") : value;
  return <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</span>;
}

function WorldProfileView({ chatId, actorId }: { chatId: string; actorId: string }) {
  const profile = useAsyncData(() => worldCharactersApi.profile(chatId, actorId), [chatId, actorId]);
  if (profile.loading) return <p role="status">Loading this world’s profile…</p>;
  if (profile.error) return <ErrorState error={profile.error} onRetry={() => profile.reload()} />;
  if (!profile.data) return null;

  return (
    <div className="space-y-2">
      <p className="font-medium text-paper-100">{profile.data.name}</p>
      <p className="text-paper-400">This is the character’s authored profile in this world.</p>
      {worldCharacterAuthoredFields(profile.data).filter(({ field }) => field !== "name").map(({ field, label, value }) => (
        <details key={field} className="rounded-md border border-ink-600 bg-ink-850 px-3">
          <summary className="touch-target cursor-pointer py-2 font-medium text-paper-200">{label}</summary>
          <div className="pb-2"><AuthoredValueView value={value} /></div>
        </details>
      ))}
    </div>
  );
}

function ImportComparison({ difference, selected, onToggle }: {
  difference: WorldCharacterDifference;
  selected: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="rounded-card border border-ink-600 bg-ink-850 px-3 pb-3">
      <label className="flex min-h-11 cursor-pointer items-center gap-2 font-medium text-paper-100">
        <input type="checkbox" checked={selected} onChange={onToggle} className="size-4 shrink-0 accent-accent-500" />
        {difference.label}
      </label>
      <dl className="grid gap-2 sm:grid-cols-2">
        <div className="min-w-0 border-l border-ink-500 pl-2">
          <dt className="mb-1 text-xs text-paper-400">In this world</dt>
          <dd><AuthoredValueView value={difference.current} /></dd>
        </div>
        <div className="min-w-0 border-l border-accent-500/50 pl-2">
          <dt className="mb-1 text-xs text-paper-400">From the Library</dt>
          <dd><AuthoredValueView value={difference.incoming} /></dd>
        </div>
      </dl>
    </div>
  );
}

type ImportDialogActions = { onCancel: () => void; onImported: () => void };

function ConfirmWorldCharacterImport({ chatId, preview, onCancel, onImported, onReload }: ImportDialogActions & {
  chatId: string;
  preview: Extract<WorldCharacterImportPreview, { status: "ready" }>;
  onReload: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const requestRef = useRef<string | null>(null);
  const applyLock = useRef(false);
  const needsRefresh = error !== null && [404, 409].includes(error.status);

  const apply = async () => {
    if (applyLock.current || selected.length === 0 || needsRefresh) return;
    applyLock.current = true;
    const requestId = (requestRef.current ??= newId());
    setSaving(true);
    setError(null);
    const result = await worldCharactersApi.applyImport(chatId, {
      actorId: preview.actorId,
      previewToken: preview.previewToken,
      requestId,
      fields: selected,
    });
    applyLock.current = false;
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onImported();
  };

  const toggle = (field: string) => {
    requestRef.current = null;
    setSelected((previous) => previous.includes(field)
      ? previous.filter((value) => value !== field)
      : [...previous, field]);
  };

  return (
    <Dialog
      title="Import from Library"
      open
      size="xl"
      onClose={() => { if (!applyLock.current) onCancel(); }}
      footer={
        <>
          <Button onClick={onCancel} disabled={saving}>Cancel</Button>
          {needsRefresh ? <Button onClick={onReload}>Review latest changes</Button> : (
            <Button variant="primary" disabled={selected.length === 0} busy={saving} onClick={() => void apply()}>
              Apply selected changes
            </Button>
          )}
        </>
      }
    >
      <p className="mb-3">
        Choose changes to apply to <strong className="text-paper-100">{preview.characterName}</strong> in this world.
        Their experiences, relationships and belongings are kept.
      </p>
      {error ? <p role="alert" className="mb-3 text-danger-300">{error.message}</p> : null}
      {preview.differences.length === 0 ? <p>No changes to import.</p> : (
        <fieldset disabled={saving || needsRefresh} className="flex min-w-0 flex-col gap-2">
          <legend className="sr-only">Changes to import</legend>
          {preview.differences.map((difference) => (
            <ImportComparison
              key={difference.field}
              difference={difference}
              selected={selected.includes(difference.field)}
              onToggle={() => toggle(difference.field)}
            />
          ))}
        </fieldset>
      )}
    </Dialog>
  );
}

const importUnavailableMessage = {
  source_missing: "This character’s Library source is no longer available.",
  source_invalid: "The Library profile could not be read. Check it in the Library and try again.",
  copy_missing: "This world’s character profile could not be recovered.",
} satisfies Record<Extract<WorldCharacterImportPreview, { status: "unavailable" }>["reason"], string>;

function WorldCharacterImportDialog({ chatId, actorId, onCancel, onImported }: ImportDialogActions & {
  chatId: string;
  actorId: string;
}) {
  const preview = useAsyncData(() => worldCharactersApi.previewImport(chatId, actorId), [chatId, actorId]);
  const data = preview.data;
  if (!preview.loading && !preview.error && data?.status === "ready" && data.actorId === actorId) {
    return (
      <ConfirmWorldCharacterImport
        key={data.previewToken}
        chatId={chatId}
        preview={data}
        onCancel={onCancel}
        onImported={onImported}
        onReload={() => preview.reload()}
      />
    );
  }
  return (
    <Dialog open title="Import from Library" onClose={onCancel} footer={<Button onClick={onCancel}>Cancel</Button>}>
      {preview.loading ? <p role="status">Checking for Library changes…</p> : null}
      {preview.error ? <ErrorState error={preview.error} onRetry={() => preview.reload()} /> : null}
      {!preview.loading && !preview.error && data?.status === "unavailable" ? (
        <p>{importUnavailableMessage[data.reason]}</p>
      ) : null}
      {!preview.loading && !preview.error && data?.status === "ready" && data.actorId !== actorId ? (
        <p role="alert">The preview returned another character. Cancel and open the intended character’s profile.</p>
      ) : null}
    </Dialog>
  );
}

export function WorldCharacterDialog({ chatId, members, initialActorId, onClose, onImported }: {
  chatId: string;
  members: readonly WorldMember[];
  initialActorId: string;
  onClose: () => void;
  onImported: () => void;
}) {
  const [selected, setSelected] = useState(initialActorId);
  const [importOpen, setImportOpen] = useState(false);
  const member = members.find((member) => member.characterId === selected) ?? members[0];
  const actorId = member?.characterId;
  if (importOpen && actorId) {
    return (
      <WorldCharacterImportDialog
        key={actorId}
        chatId={chatId}
        actorId={actorId}
        onCancel={() => setImportOpen(false)}
        onImported={() => {
          setImportOpen(false);
          onImported();
        }}
      />
    );
  }

  return (
    <Dialog
      open
      title="World character profile"
      size="lg"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={!actorId} onClick={() => setImportOpen(true)}>Import from Library</Button>
        </>
      }
    >
      {members.length > 1 ? (
        <label className="mb-3 flex flex-col gap-1">
          Character
          <Select value={actorId} onChange={(event) => setSelected(event.currentTarget.value)}>
            {members.map((member) => <option key={member.characterId} value={member.characterId}>{member.name}</option>)}
          </Select>
        </label>
      ) : null}
      {actorId ? <WorldProfileView key={actorId} chatId={chatId} actorId={actorId} /> : (
        <p>There are no character profiles to view in this world.</p>
      )}
    </Dialog>
  );
}
