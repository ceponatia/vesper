"use client";

import { useState } from "react";
import {
  intimateActivities,
  type IntimateAction,
  type IntimateProfile,
  type IntimateRole,
} from "@vesper/simulation-core/contracts/intimate";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { isActivityAdult } from "@/contracts/world/life-stage";

type PreferenceFields = Omit<IntimateProfile, "interest" | "overrides">;
type ActivityOverride = NonNullable<IntimateProfile["overrides"]>[number];
type ActivityScope = Pick<ActivityOverride, "action" | "role">;
type Restriction = "boundary" | "privateOnly";
type SelectPreference = Exclude<keyof PreferenceFields, Restriction>;

const preferenceOptions = {
  disposition: {
    label: "Disposition",
    options: { repulsed: "Repulsed", uncomfortable: "Uncomfortable", indifferent: "Indifferent", accommodating: "Accommodating", curious: "Curious", enjoying: "Enjoys it", enthusiastic: "Enthusiastic" },
  },
  acceptance: {
    label: "Attitude toward a partner’s interest",
    options: { accepting: "Accepting", unsure: "Unsure", rejecting: "Rejecting" },
  },
  initiation: {
    label: "Initiative",
    options: { volunteer: "Volunteers", cue: "Responds to cues", wait: "Waits for a request" },
  },
  lead: {
    label: "Lead",
    options: { lead: "Leads", follow: "Follows", share: "Shares the lead" },
  },
  motivation: {
    label: "Motivation",
    options: { self: "Own interest", partner: "Partner's interest", explore: "Exploration" },
  },
  scent: {
    label: "Scent",
    options: { fresh: "Fresh", natural: "Natural", strong: "Strong" },
  },
} satisfies {
  [Key in SelectPreference]: { label: string; options: Record<NonNullable<PreferenceFields[Key]>, string> };
};

const restrictions = {
  privateOnly: "Private only",
  boundary: "Hard refusal",
} satisfies Record<Restriction, string>;

const restrictionKeys = Object.keys(restrictions) as Restriction[];
const preferenceKeys = Object.keys(preferenceOptions) as SelectPreference[];

const roleLabels = { actor: "Performer", recipient: "Recipient" } satisfies Record<IntimateRole, string>;
const roleKeys = Object.keys(roleLabels) as IntimateRole[];
const actionKeys = Object.keys(intimateActivities) as IntimateAction[];

function scopeId({ action, role }: ActivityScope): string {
  return role ? `${action}:${role}` : action;
}

function PreferenceControls({
  label,
  value,
  onChange,
  inherited,
}: {
  label: string;
  value: PreferenceFields;
  onChange: (patch: Partial<PreferenceFields>) => void;
  inherited?: PreferenceFields;
}) {
  const emptyLabel = inherited ? "Inherit" : "Not set";
  return (
    <fieldset aria-label={label} className="grid min-w-0 gap-4 sm:grid-cols-2">
      {preferenceKeys.map((key) => {
        const { label, options } = preferenceOptions[key];
        return (
          <Field key={key} label={label}>
            {(id) => (
              <Select
                id={id}
                value={value[key] ?? ""}
                onChange={(event) => onChange({ [key]: event.target.value || undefined })}
              >
                <option value="">{emptyLabel}</option>
                {Object.entries(options).map(([option, label]) => <option key={option} value={option}>{label}</option>)}
              </Select>
            )}
          </Field>
        );
      })}
      {restrictionKeys.map((key) => {
        const locked = inherited?.[key] === true;
        return (
          <Field key={key} label={restrictions[key]} hint={locked ? "Required by a broader preference." : undefined}>
            {(id, help) => (
              <Select
                id={id}
                {...help}
                disabled={locked}
                value={locked ? "" : String(value[key] ?? "")}
                onChange={(event) => {
                  const selected = event.target.value;
                  onChange({ [key]: selected === "" ? undefined : selected === "true" });
                }}
              >
                <option value="">{locked ? "Yes (inherited)" : emptyLabel}</option>
                <option value="true">Yes</option>
                <option value="false">No</option>
              </Select>
            )}
          </Field>
        );
      })}
    </fieldset>
  );
}

/** Keep scopes sparse, and remove a narrower "No" if a broader rule now requires "Yes". */
function withOverrides(profile: IntimateProfile, overrides: ActivityOverride[]): IntimateProfile {
  const next = overrides
    .map((override) => {
      const actionRule = override.role
        ? overrides.find((rule) => rule.action === override.action && !rule.role)
        : undefined;
      const rule = { ...override };
      for (const key of restrictionKeys) {
        if (rule[key] === false && (profile[key] || actionRule?.[key])) delete rule[key];
      }
      return rule;
    })
    .filter((rule) => [...preferenceKeys, ...restrictionKeys].some((key) => rule[key] !== undefined));
  if (next.length > 0) return { ...profile, overrides: next };

  const result = { ...profile };
  delete result.overrides;
  return result;
}

function ActivityOverrides({
  value,
  onChange,
}: {
  value: IntimateProfile;
  onChange: (next: IntimateProfile) => void;
}) {
  const [selectedScope, setSelectedScope] = useState("");
  const overrides = value.overrides ?? [];
  const scopes = actionKeys
    .filter((action) => intimateActivities[action].interest === value.interest)
    .flatMap<ActivityScope>((action) => [{ action }, ...roleKeys.map((role) => ({ action, role }))]);
  const scope = scopes.find((option) => scopeId(option) === selectedScope);
  const selectedRule = overrides.find((rule) => scopeId(rule) === selectedScope);
  const actionRule = scope?.role
    ? overrides.find((rule) => rule.action === scope.action && !rule.role)
    : undefined;

  return (
    <Disclosure
      title="Activity and role overrides"
      description={overrides.length ? `${overrides.length} configured` : undefined}
    >
      <Field label="Override scope" hint="Choose an activity or a participant’s role. Empty fields inherit broader preferences.">
        {(id, help) => (
          <Select id={id} {...help} value={selectedScope} onChange={(event) => setSelectedScope(event.target.value)}>
            <option value="">Choose an activity or role</option>
            {scopes.map((option) => {
              const id = scopeId(option);
              const activity = intimateActivities[option.action].label;
              const role = option.role ? roleLabels[option.role] : "Any role";
              const saved = overrides.some((rule) => scopeId(rule) === id);
              return <option key={id} value={id}>{activity} · {role}{saved ? " (configured)" : ""}</option>;
            })}
          </Select>
        )}
      </Field>
      {scope ? (
        <PreferenceControls
          label="Scoped preferences"
          value={selectedRule ?? {}}
          inherited={{
            privateOnly: value.privateOnly || actionRule?.privateOnly,
            boundary: value.boundary || actionRule?.boundary,
          }}
          onChange={(patch) => onChange(withOverrides(value, [
            ...overrides.filter((rule) => scopeId(rule) !== selectedScope),
            { ...scope, ...selectedRule, ...patch },
          ]))}
        />
      ) : null}
    </Disclosure>
  );
}

export function IntimatePreferencesEditor({
  profile,
  onChange,
}: {
  profile: Parameters<typeof isActivityAdult>[0] & { intimatePreference?: IntimateProfile | null };
  onChange: (next: IntimateProfile | null) => void;
}) {
  if (!isActivityAdult(profile)) {
    return profile.speciesId === "human" && !profile.age?.trim() ? (
      <p className="text-xs text-paper-500 sm:col-span-2">
        Enter an adult age in years under Profile to edit adult-only preferences.
      </p>
    ) : null;
  }
  const value = profile.intimatePreference;

  return (
    <div className="flex min-w-0 flex-col gap-4 sm:col-span-2">
      <Field
        label="Intimate interest"
        hint={value
          ? "Choosing Not set clears the interest, limits, and overrides. Consent is still needed in each scene."
          : "Optional. This describes preferences and boundaries. Consent is still needed in each scene."}
      >
        {(id, help) => (
          <Select id={id} {...help} value={value?.interest ?? ""} onChange={(event) => {
            const interest = event.target.value;
            if (interest === (value?.interest ?? "")) return;
            onChange(interest === "foot-fetish" ? { interest } : null);
          }}>
            <option value="">Not set</option>
            <option value="foot-fetish">Foot fetish</option>
          </Select>
        )}
      </Field>
      {value ? (
        <Disclosure title="Refine intimate preference">
          <PreferenceControls
            label="General preferences"
            value={value}
            onChange={(patch) => onChange(withOverrides({ ...value, ...patch }, value.overrides ?? []))}
          />
          <ActivityOverrides value={value} onChange={onChange} />
        </Disclosure>
      ) : null}
    </div>
  );
}
