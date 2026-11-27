"use client";

import type { ImageProfileOption } from "@/lib/client/api";
import { Select } from "@/components/ui/select";

/**
 * The shared profile picker — the successor to the registry model picker. Every
 * surface that chooses how an image is made — the portrait studio's two
 * sections, the chat scene strip, the scenario modal — renders this, so they
 * agree on what an empty list and a still-loading list look like.
 *
 * The value is a PROFILE id; `""` means "whatever this task's default is",
 * which is what the server resolves when no id is sent — and it is a REAL
 * option ("Task default", always first), so a fresh chat's legacy sentinel
 * (`"reference"`) and a pick that is no longer offered stays visible
 * instead of rendering a blank control. The stored fields the value lands in
 * (`modelId`, `sceneModel`) are unchanged and may still hold legacy MODEL ids
 * — the resolver's step 2 keeps those working — so the picker maps a legacy
 * value onto that model's profile for display (see {@link displayedProfileId}).
 *
 * When several profiles use the same model they group under its label, and a
 * selected profile's operator warning renders beneath the control — visible
 * BEFORE use, never
 * blocking (the Wan moderation caveat is the first occupant).
 */
export function ImageProfileSelect({
  id,
  profiles,
  value,
  onChange,
  disabled,
  title,
  className = "",
  emptyHint = "No image profile is offered for this.",
}: {
  id?: string;
  /** Null while loading — the picker shows a single placeholder and stays usable. */
  profiles: ImageProfileOption[] | null;
  value: string;
  onChange: (profileId: string) => void;
  disabled?: boolean;
  title?: string;
  className?: string;
  emptyHint?: string;
}) {
  if (profiles !== null && profiles.length === 0 && (!value || value === "reference")) {
    return <p className="text-xs text-paper-500">{emptyHint}</p>;
  }

  const selection = resolveProfileSelection(value, profiles);
  const displayed = selection.displayedId;
  const selected = selection.profile;

  // Group under each model's label, preserving the offered (sort) order.
  const groups: { modelId: string; modelLabel: string; entries: ImageProfileOption[] }[] = [];
  for (const profile of profiles ?? []) {
    const group = groups.find((candidate) => candidate.modelId === profile.modelId);
    if (group) group.entries.push(profile);
    else groups.push({ modelId: profile.modelId, modelLabel: profile.modelLabel, entries: [profile] });
  }

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Select
        id={id}
        value={displayed}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        title={title}
        className={className}
        aria-label="Image profile"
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
      {selection.substituted ? <p className="text-xs text-danger-300">Choose an available profile or Task default.</p> : null}
      {selected ? (
        <div className="flex flex-col gap-0.5 text-[11px] text-paper-500">
          <p>
            {"Using "}
            <span className="text-paper-300">{selected.label}</span>{" "}
            on <span className="text-paper-300">{selected.modelLabel}</span> · {profileTierLabel(selected.tier)}
          </p>
          <p>{selected.purpose} {selected.tradeoff}</p>
          {selected.operatorWarning ? <p title={selected.operatorWarning}>{selected.operatorWarning}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * What the control SHOWS for a stored value: the profile itself when the value
 * names one, or — for a legacy stored MODEL id — that model's default-then-first
 * offered profile. An unavailable explicit choice stays selected and disabled until
 * the user chooses an available profile or Task default.
 */
export function resolveProfileSelection(value: string, profiles: ImageProfileOption[] | null): {
  displayedId: string;
  profile: ImageProfileOption | null;
  defaultProfile: ImageProfileOption | null;
  substituted: boolean;
} {
  if (!profiles) return { displayedId: value, profile: null, defaultProfile: null, substituted: false };
  const defaultProfile = profiles.find((profile) => profile.isDefault) ?? profiles[0] ?? null;
  if (!value || value === "reference") return { displayedId: "", profile: defaultProfile, defaultProfile, substituted: false };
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
