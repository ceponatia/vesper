"use client";

import { useId } from "react";
import { ControlCell } from "@/components/ui/control-row";
import { isDefaultImageProfileSelection } from "@/contracts/images/image-model-catalog";
import type { ImageProfileOption, ImageProfileTask } from "@/lib/client/api";
import { Select } from "@/components/ui/select";

/**
 * The shared profile picker — the successor to the registry model picker. Every
 * surface that chooses how an image is made — the portrait studio's two
 * sections, the chat scene strip, the scenario modal — renders this, so they
 * agree on what an empty list and a still-loading list look like.
 *
 * An empty selection and known scene default aliases display as Task default.
 * A saved model ID or slug displays its offered profile, while an unavailable
 * selection remains visible so the user can replace it.
 *
 * When several profiles use the same model they group under its label, and a
 * selected profile's purpose, tradeoff and operator warning can appear beneath
 * the control. Scene pickers omit those notes but keep the selection summary
 * and actionable availability messages.
 */
export function ImageProfileSelect({
  id,
  label,
  task,
  profiles,
  value,
  onChange,
  disabled,
  title,
  className = "",
  emptyHint = "No image profile is offered for this.",
}: {
  id?: string;
  label?: string;
  task: ImageProfileTask;
  /** Null while loading — the picker shows a single placeholder and stays usable. */
  profiles: ImageProfileOption[] | null;
  value: string;
  onChange: (profileId: string) => void;
  disabled?: boolean;
  title?: string;
  className?: string;
  emptyHint?: string;
}) {
  const ownId = useId();
  const controlId = id ?? ownId;
  const labelNode = label ? <label htmlFor={controlId} className="block text-sm font-medium text-paper-300">{label}</label> : undefined;
  if (profiles !== null && profiles.length === 0 && isDefaultImageProfileSelection(task, value)) {
    return <ControlCell label={label ? <span className="block text-sm font-medium text-paper-300">{label}</span> : undefined}>
      <p className="text-xs text-paper-500">{emptyHint}</p>
    </ControlCell>;
  }

  const selection = resolveProfileSelection(value, profiles, task);
  const displayed = selection.displayedId;
  const selected = selection.profile;

  // Group under each model's label, preserving the offered (sort) order.
  const groups: { modelId: string; modelLabel: string; entries: ImageProfileOption[] }[] = [];
  for (const profile of profiles ?? []) {
    const group = groups.find((candidate) => candidate.modelId === profile.modelId);
    if (group) group.entries.push(profile);
    else groups.push({ modelId: profile.modelId, modelLabel: profile.modelLabel, entries: [profile] });
  }

  const notes = selected || selection.substituted ? (
    <div className="flex flex-col gap-1">
      {selection.substituted ? <p className="text-xs text-danger-300">Choose an available profile or Task default.</p> : null}
      {selected ? (
        <div className="flex flex-col gap-0.5 text-[11px] text-paper-500">
          <p>
            {"Using "}
            <span className="text-paper-300">{selected.label}</span>{" "}
            on <span className="text-paper-300">{selected.modelLabel}</span> · {profileTierLabel(selected.tier)}
          </p>
          {task !== "scene" ? (
            <>
              <p>{selected.purpose} {selected.tradeoff}</p>
              {selected.operatorWarning ? <p title={selected.operatorWarning}>{selected.operatorWarning}</p> : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <ControlCell label={labelNode} note={notes}>
      {(descriptionId) => (
        <Select
          id={controlId}
          value={displayed}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          title={title}
          className={className}
          aria-label={label ? undefined : "Image profile"}
          aria-describedby={descriptionId}
        >
          {profiles === null ? (
            <option value="">Loading profiles…</option>
          ) : (
            <>
              <option value="">
                {selection.defaultProfile
                  ? `Task default — ${selection.defaultProfile.label} · ${selection.defaultProfile.modelLabel}`
                  : "Task default"}
              </option>
              {selection.substituted ? <option value={value} disabled>Saved choice unavailable</option> : null}
              {groups.map((group) => (
                <optgroup key={group.modelId} label={group.modelLabel}>
                  {group.entries.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </>
          )}
        </Select>
      )}
    </ControlCell>
  );
}

/**
 * What the control SHOWS for a stored value: the profile itself when the value
 * names one, or — for a legacy stored MODEL id — that model's default-then-first
 * offered profile. An unavailable explicit choice stays selected and disabled until
 * the user chooses an available profile or Task default.
 */
export function resolveProfileSelection(value: string, profiles: ImageProfileOption[] | null, task: ImageProfileTask): {
  displayedId: string;
  profile: ImageProfileOption | null;
  defaultProfile: ImageProfileOption | null;
  substituted: boolean;
} {
  if (!profiles) return { displayedId: value, profile: null, defaultProfile: null, substituted: false };
  const defaultProfile = profiles.find((profile) => profile.isDefault) ?? profiles[0] ?? null;
  if (isDefaultImageProfileSelection(task, value)) {
    return { displayedId: "", profile: defaultProfile, defaultProfile, substituted: false };
  }
  const explicit = profiles.find((profile) => profile.id === value);
  if (explicit) return { displayedId: explicit.id, profile: explicit, defaultProfile, substituted: false };
  const onModel = profiles.filter((profile) => profile.modelId === value || profile.modelSlug === value);
  const legacy = onModel.find((profile) => profile.isDefault) ?? onModel[0] ?? null;
  if (legacy) return { displayedId: legacy.id, profile: legacy, defaultProfile, substituted: false };
  return { displayedId: value, profile: null, defaultProfile, substituted: true };
}

function profileTierLabel(tier: ImageProfileOption["tier"]): string {
  if (tier === "fast") return "Fast";
  if (tier === "quality") return "Quality";
  if (tier === "specialized") return "Specialized";
  return "Standard";
}

/**
 * What to send the server: the explicit pick (a profile id, or a legacy stored
 * model id — the resolver accepts both), or nothing for "Task default" — the
 * server resolves the task's default itself, and sending a guess would freeze
 * today's default into a stored pick.
 */
export function pickedProfileId(value: string): string | undefined {
  return value || undefined;
}
