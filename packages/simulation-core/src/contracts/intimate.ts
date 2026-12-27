import { z } from "zod";

const intimateInterestSchema = z.enum(["foot-fetish"]);
export const intimateRoleSchema = z.enum(["actor", "recipient"]);

export type IntimateRole = z.infer<typeof intimateRoleSchema>;

type IntimateActivity = {
  interest: z.infer<typeof intimateInterestSchema>;
  label: string;
  roles: Record<IntimateRole, string>;
  target: { role: IntimateRole; part: "feet" };
  physicalSupport: boolean;
};

/** Action roles describe the participants; the body target can belong to either role. */
export const intimateActivities = {
  "action.sniff_feet": {
    interest: "foot-fetish",
    label: "Sniff feet",
    roles: { actor: "performer", recipient: "target" },
    target: { role: "recipient", part: "feet" },
    physicalSupport: true,
  },
  "action.footjob": {
    interest: "foot-fetish",
    label: "Footjob",
    roles: { actor: "performer", recipient: "target" },
    target: { role: "actor", part: "feet" },
    physicalSupport: false,
  },
  "action.kiss_feet": {
    interest: "foot-fetish",
    label: "Kiss feet",
    roles: { actor: "performer", recipient: "target" },
    target: { role: "recipient", part: "feet" },
    physicalSupport: false,
  },
} as const satisfies Record<`action.${string}`, IntimateActivity>;

export type IntimateAction = keyof typeof intimateActivities;

export const intimateActionSchema = z.enum(Object.keys(intimateActivities) as IntimateAction[]);
const intimateDispositionSchema = z.enum([
  "repulsed",
  "uncomfortable",
  "indifferent",
  "accommodating",
  "curious",
  "enjoying",
  "enthusiastic",
]);

export type IntimateDisposition = z.infer<typeof intimateDispositionSchema>;

const preferenceRuleSchema = z.strictObject({
  /** Attitude toward a partner having the interest. */
  acceptance: z.enum(["accepting", "unsure", "rejecting"]).optional(),
  disposition: intimateDispositionSchema.optional(),
  motivation: z.enum(["self", "partner", "explore"]).optional(),
  initiation: z.enum(["volunteer", "cue", "wait"]).optional(),
  lead: z.enum(["lead", "follow", "share"]).optional(),
  boundary: z.boolean().optional(),
  privateOnly: z.boolean().optional(),
  scent: z.enum(["fresh", "natural", "strong"]).optional(),
});

const overrideSchema = preferenceRuleSchema.extend({
  action: intimateActionSchema,
  role: intimateRoleSchema.optional(),
});
const restrictions = ["boundary", "privateOnly"] as const;

/** Authored preferences inform decisions; authorization is held separately. */
export const intimateProfileSchema = preferenceRuleSchema
  .extend({
    interest: intimateInterestSchema,
    overrides: z.array(overrideSchema).optional(),
  })
  .superRefine((profile, context) => {
    const overrides = profile.overrides ?? [];
    const actionRules = new Map(overrides
      .filter((rule) => rule.role === undefined)
      .map((rule) => [rule.action, rule] as const));
    const seen = new Set<string>();

    overrides.forEach((rule, index) => {
      const scope = `${rule.action}:${rule.role ?? "any"}`;
      if (seen.has(scope)) {
        context.addIssue({
          code: "custom",
          path: ["overrides", index],
          message: "Duplicate action and role scope",
        });
      }
      seen.add(scope);

      if (intimateActivities[rule.action].interest !== profile.interest) {
        context.addIssue({
          code: "custom",
          path: ["overrides", index, "action"],
          message: "Action must match the profile interest",
        });
      }

      const actionRule = rule.role === undefined ? undefined : actionRules.get(rule.action);
      for (const restriction of restrictions) {
        if (rule[restriction] === false && (profile[restriction] || actionRule?.[restriction])) {
          context.addIssue({
            code: "custom",
            path: ["overrides", index, restriction],
            message: "Override cannot relax a restriction",
          });
        }
      }
    });
  });

export type IntimateProfile = z.infer<typeof intimateProfileSchema>;

type PreferenceRule = z.infer<typeof preferenceRuleSchema>;
type Restriction = (typeof restrictions)[number];
type ResolvedIntimatePreference = PreferenceRule & Pick<IntimateProfile, "interest"> & {
  disposition: IntimateDisposition;
};

/** Curiosity is the sole default. Missing authored signals remain unknown. */
export function resolveIntimatePreference(
  profile: IntimateProfile | undefined,
  action: IntimateAction,
  role: IntimateRole,
): ResolvedIntimatePreference | undefined {
  if (!profile || intimateActivities[action].interest !== profile.interest) return undefined;

  const actionRule = profile.overrides?.find((rule) => rule.action === action && rule.role === undefined);
  const roleRule = profile.overrides?.find((rule) => rule.action === action && rule.role === role);

  const field = <K extends keyof PreferenceRule>(key: K): PreferenceRule[K] =>
    roleRule?.[key] ?? actionRule?.[key] ?? profile[key];

  const restricted = (key: Restriction): boolean | undefined => {
    if (profile[key] || actionRule?.[key] || roleRule?.[key]) return true;
    return field(key);
  };

  return {
    interest: profile.interest,
    acceptance: field("acceptance"),
    disposition: field("disposition") ?? "curious",
    motivation: field("motivation"),
    initiation: field("initiation"),
    lead: field("lead"),
    boundary: restricted("boundary"),
    privateOnly: restricted("privateOnly"),
    scent: field("scent"),
  };
}
