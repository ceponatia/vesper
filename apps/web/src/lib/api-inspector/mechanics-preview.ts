import { z } from "zod";
import { arrayOf, textOr } from "@/lib/client/api/shared";

/**
 * The read-only affordance preview: the staged calculation for every domain this
 * lane can feed. Every field heals —
 * this is a debug surface, and a shape drift should show a gap, not an error page.
 */
const previewValueSchema = z.object({ path: textOr(""), value: textOr("") });

export const affordancePreviewResolutionSchema = z.object({
  phenomenonId: textOr(""),
  kind: z.enum(["observation", "constraint", "suppressed"]).catch("suppressed"),
  code: textOr(""),
  detail: textOr(""),
  band: textOr(""),
  locationId: textOr(""),
  tags: z.array(z.string()).catch([]),
});
export type AffordancePreviewResolution = z.infer<typeof affordancePreviewResolutionSchema>;

export const affordancePreviewDomainSchema = z.object({
  domainId: textOr(""),
  inputs: arrayOf(z.object({ key: textOr(""), status: textOr("") })),
  profile: arrayOf(previewValueSchema).nullable().catch(null),
  mechanics: arrayOf(previewValueSchema),
  resolutions: arrayOf(affordancePreviewResolutionSchema),
  evidence: z.array(z.string()).catch([]),
  diagnostics: arrayOf(z.object({ level: textOr("info"), code: textOr(""), message: textOr("") })),
});
export type AffordancePreviewDomain = z.infer<typeof affordancePreviewDomainSchema>;

export const affordancePreviewSchema = z.object({
  storyTime: z.number().catch(0),
  domains: arrayOf(affordancePreviewDomainSchema),
  perception: z
    .object({
      exposure: arrayOf(z.object({ locationId: textOr(""), exposure: textOr("unknown") })),
      channels: arrayOf(z.object({ channel: textOr(""), available: z.boolean().catch(false) })),
    })
    .catch({ exposure: [], channels: [] }),
  observations: arrayOf(affordancePreviewResolutionSchema),
  suppressed: arrayOf(affordancePreviewResolutionSchema),
  cues: arrayOf(z.object({ phenomenonId: textOr(""), band: textOr(""), line: textOr("") })),
  coverage: z
    .object({
      atMinutes: z.number().catch(0),
      entries: arrayOf(
        z.object({
          locationId: textOr(""),
          band: textOr("opaque"),
          evidence: arrayOf(
            z.object({ garmentId: textOr(""), regionId: textOr(""), effectiveOpacity: z.number().catch(0) }),
          ),
        }),
      ),
    })
    .nullable()
    .catch(null),
});
export type AffordancePreview = z.infer<typeof affordancePreviewSchema>;

/**
 * The read-only narrator physical-guidance preview: input authority → committed
 * state → candidates → selection → rendered lines. Every field heals, like the
 * affordance preview above — a debug surface should show a gap, never an error page.
 */
const guidanceCandidateSchema = z.object({
  kind: z.enum(["constraint", "correction"]).catch("constraint"),
  fingerprint: textOr(""),
  id: textOr(""),
  disclosure: textOr(""),
  grade: textOr(""),
  locusIds: z.array(z.string()).catch([]),
  prohibitedClaimCodes: z.array(z.string()).catch([]),
  allowedClaimCodes: z.array(z.string()).catch([]),
  areas: z.array(z.string()).catch([]),
  evidence: z.array(z.string()).catch([]),
});
export type PhysicalGuidanceCandidate = z.infer<typeof guidanceCandidateSchema>;

/** One resolved physical action (the contact leg), as the inspector lists it. */
const guidanceActionOutcomeSchema = z.object({
  fingerprint: textOr(""),
  actionId: textOr(""),
  status: textOr("unresolved"),
  disclosure: textOr(""),
  narratorMustResolve: z.boolean().catch(false),
  resultCodes: z.array(z.string()).catch([]),
  evidence: z.array(z.string()).catch([]),
});
export type PhysicalGuidanceActionOutcome = z.infer<typeof guidanceActionOutcomeSchema>;

export const physicalGuidancePreviewSchema = z.object({
  flagEnabled: z.boolean().catch(false),
  contactFlagEnabled: z.boolean().catch(false),
  inputAuthority: z
    .object({
      narratorInput: z.boolean().catch(false),
      message: textOr(""),
      spans: arrayOf(z.object({ kind: textOr(""), eligible: z.boolean().catch(false), text: textOr("") })),
      eligibleSpans: z.number().catch(0),
    })
    .catch({ narratorInput: false, message: "", spans: [], eligibleSpans: 0 }),
  committed: z
    .object({
      wetnessBand: textOr("—"),
      wetnessCause: textOr("—"),
      arrangement: textOr("—"),
      coveredFraction: textOr("—"),
      available: arrayOf(z.object({ owner: textOr(""), available: z.boolean().catch(false) })),
    })
    .catch({ wetnessBand: "—", wetnessCause: "—", arrangement: "—", coveredFraction: "—", available: [] }),
  relevance: z
    .object({
      relevant: z.boolean().catch(false),
      signals: z.array(z.string()).catch([]),
      constraints: arrayOf(
        z.object({ code: textOr(""), admitted: z.boolean().catch(false), reason: textOr("") }),
      ),
    })
    .catch({ relevant: false, signals: [], constraints: [] }),
  candidates: z
    .object({
      constraints: arrayOf(guidanceCandidateSchema),
      corrections: arrayOf(guidanceCandidateSchema),
      actionOutcomes: arrayOf(guidanceActionOutcomeSchema),
      diagnostics: arrayOf(z.object({ level: textOr("info"), code: textOr(""), message: textOr("") })),
    })
    .catch({ constraints: [], corrections: [], actionOutcomes: [], diagnostics: [] }),
  selection: z
    .object({
      constraints: z.array(z.string()).catch([]),
      corrections: z.array(z.string()).catch([]),
      actionOutcomes: z.array(z.string()).catch([]),
      dropped: z.array(z.string()).catch([]),
    })
    .catch({ constraints: [], corrections: [], actionOutcomes: [], dropped: [] }),
  rendered: z.array(z.string()).catch([]),
});
export type PhysicalGuidancePreview = z.infer<typeof physicalGuidancePreviewSchema>;
