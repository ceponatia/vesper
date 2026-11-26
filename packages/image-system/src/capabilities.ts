import { profileEligibility, referenceCapacity, type ResolvedImageProfile } from "@vesper/image-core";

/** An entry in a catalog already curated by the host. Provider is a host binding key. */
export interface ImageEndpointBinding {
  provider: string;
  /** Fixed transport revision, where the provider binding itself selects one. */
  revision?: string;
  profile: ResolvedImageProfile;
}

/** No match means unknown to this catalog. A matching entry can declare an operation unsupported. */
export function listCapabilities(catalog: readonly ImageEndpointBinding[], endpointId?: string) {
  return catalog.flatMap(({ provider, revision, profile: { model, profile } }) => {
    if (endpointId !== undefined && endpointId !== profile.id) return [];
    const eligible = profile.enabled && profile.imageModelId === model.id && profileEligibility(profile, model).ok;
    return [{
      endpointId: profile.id,
      provider,
      modelId: model.id,
      model: model.slug,
      catalogRevision: model.probedVersionId,
      boundRevision: revision ?? null,
      operations: {
        generate: eligible && profile.operation === "generate",
        edit: eligible && profile.operation === "edit",
      },
      controls: model.advancedCapabilities.controls,
      // An absent control is unknown on rows without an input inventory.
      unlistedControls: model.advancedCapabilities.knownInputFields.length ? "unsupported" as const : "unknown" as const,
      defaults: profile.controlDefaults,
      limits: {
        references: referenceCapacity(model),
        referencePolicy: profile.referencePolicy,
        aspects: model.supportedAspects,
        timeoutMs: profile.timeoutMs,
      },
    }];
  });
}
