"use client";

import { useState } from "react";
import { type ImageCatalogModel, imageProviderNames } from "@/contracts/images/image-model-catalog";
import {
  civitaiRegistrationChoices,
  imageRegistrationProviders,
  registrationWorkflowLabels,
  type ImageRegistrationPreview,
  type ImageRegistrationProvider,
  type ImageRegistrationWorkflow,
} from "@/contracts/images/image-model-registration";
import { adminImageModelsApi } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

export function ImageModelRegistrationDialog({
  onClose,
  onRegistered,
}: {
  onClose: () => void;
  onRegistered: (model: ImageCatalogModel) => void;
}) {
  const [provider, setProvider] = useState<ImageRegistrationProvider | null>(null);
  const [identifier, setIdentifier] = useState("");
  const [candidate, setCandidate] = useState<ImageRegistrationPreview | null>(null);
  const [label, setLabel] = useState("");
  const [workflows, setWorkflows] = useState<ImageRegistrationWorkflow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changeIdentifier = (value: string) => {
    setIdentifier(value);
    setCandidate(null);
    setError(null);
  };

  async function submit() {
    if (!provider || !identifier.trim()) return;
    setBusy(true);
    setError(null);
    if (candidate === null) {
      const result = await adminImageModelsApi.inspectRegistration({ action: "inspect", provider, identifier: identifier.trim() });
      setBusy(false);
      if (!result.ok) return setError(result.error.message);
      setCandidate(result.data.candidate);
      setLabel(result.data.candidate.label);
      const suggested = result.data.candidate.workflows[0];
      setWorkflows(suggested === undefined ? [] : [suggested]);
      return;
    }
    const result = await adminImageModelsApi.register({
      action: "register", provider, identifier: identifier.trim(), workflows,
      expectedSlug: candidate.slug, expectedVersionId: candidate.versionId,
      ...(label.trim() ? { label: label.trim() } : {}),
    });
    setBusy(false);
    if (!result.ok) {
      if (result.error.code === "image_model.probe_changed") setCandidate(null);
      setError(result.error.message);
      return;
    }
    onRegistered(result.data.model);
  }

  return (
    <Dialog
      open
      title="Add an image model"
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <Button variant="quiet" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => void submit()}
            busy={busy}
            disabled={!provider || !identifier.trim() || (candidate !== null && workflows.length === 0)}
          >
            {candidate === null ? "Check model" : "Add model"}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label="Provider">
          {(id) => (
            <Select id={id} value={provider ?? ""} disabled={busy} onChange={(event) => {
              setProvider(imageRegistrationProviders.find((entry) => entry === event.target.value) ?? null);
              changeIdentifier("");
            }}>
              <option value="">Choose a provider</option>
              {imageRegistrationProviders.map((entry) => <option key={entry} value={entry}>{imageProviderNames[entry]}</option>)}
            </Select>
          )}
        </Field>
        {provider === "civitai" ? (
          <Field label="Civitai hosted model" hint="Only checkpoints with a Vesper execution binding can be added.">
            {(id) => (
              <Select id={id} value={identifier} disabled={busy} onChange={(event) => changeIdentifier(event.target.value)}>
                <option value="">Choose a hosted model</option>
                {civitaiRegistrationChoices.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
              </Select>
            )}
          </Field>
        ) : provider !== null ? (
          <Field
            label={provider === "replicate" ? "Replicate model path" : "Wiro endpoint"}
            hint={provider === "replicate"
              ? "Use owner/name. To choose an exact revision, append : followed by its version hash."
              : "Use owner/project. Wiro does not offer a revision to pin."}
          >
            {(id) => (
              <Input
                id={id}
                value={identifier}
                disabled={busy}
                maxLength={200}
                onChange={(event) => changeIdentifier(event.target.value)}
                placeholder={provider === "replicate" ? "owner/name" : "owner/project"}
                spellCheck={false}
              />
            )}
          </Field>
        ) : null}
        {candidate !== null ? (
          <>
            <div className="rounded-card border border-ink-600 p-3">
              <p className="break-all font-medium">{candidate.slug}</p>
              <p className="break-all text-xs text-paper-400">
                {candidate.versionId ? `Provider version: ${candidate.versionId}` : "No immutable revision"}
                {candidate.canGenerate ? " · Generates" : ""}{candidate.canEdit ? " · Edits" : ""}
              </p>
            </div>
            <Field label="Display name">
              {(id) => <Input id={id} value={label} maxLength={120} disabled={busy} onChange={(event) => setLabel(event.target.value)} />}
            </Field>
            <fieldset className="grid gap-2">
              <legend className="mb-1 text-sm font-medium">Compatible workflows</legend>
              {candidate.workflows.map((workflow) => (
                <label key={workflow} className="flex items-center gap-2 text-paper-300">
                  <input
                    type="checkbox"
                    checked={workflows.includes(workflow)}
                    disabled={busy}
                    onChange={() => setWorkflows((current) => current.includes(workflow)
                      ? current.filter((entry) => entry !== workflow)
                      : [...current, workflow])}
                    className="accent-accent-500"
                  />
                  {registrationWorkflowLabels[workflow]}
                </label>
              ))}
            </fieldset>
          </>
        ) : null}
        {error ? <p role="alert" className="text-danger-300">{error}</p> : null}
        <p className="text-xs text-paper-500">Checking and adding a model do not generate an image. New models start in the admin tools only.</p>
      </div>
    </Dialog>
  );
}
