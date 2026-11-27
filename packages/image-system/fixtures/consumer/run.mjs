import assert from "node:assert/strict";
import { imageModelProfileSchema, imageModelSchema, listCapabilities } from "@vesper/image-system";
import { createImageSystem } from "@vesper/image-system/server";
import { createReplicateClient } from "@vesper/image-system/server/replicate";

globalThis.fetch = async () => assert.fail("The offline consumer made a network request");

const replicate = createReplicateClient({
  apiToken: null,
  safetyCheckerDisabled: false,
  predictionTimeoutMs: 30_000,
});
assert.equal(replicate.configured, false);
assert.deepEqual(await replicate.runReplicatePreprocessor({
  slug: "test-company/pose",
  versionId: "offline-pin",
  image: Buffer.from([4, 2]),
  imageField: "image",
}), { ok: false, error: "REPLICATE_API_TOKEN not configured" });

const model = imageModelSchema.parse({
  id: "postcard-model",
  slug: "test-company/postcard-model",
  label: "Postcard illustration",
  canGenerate: true,
  canEdit: false,
  supportedAspects: ["3:4"],
  advancedCapabilities: { controls: {
    seed: { field: "sample_seed", type: "integer", minimum: 41, maximum: 41 },
    guidance: { field: "prompt_strength", type: "number", maximum: 10 },
  } },
});
const profile = imageModelProfileSchema.parse({
  id: "postcards",
  imageModelId: model.id,
  key: "catalog",
  label: "Postcards",
  task: "portrait",
  operation: "generate",
  promptStrategy: "text_to_image_description",
  controlDefaults: { guidance: 4 },
});
const endpoint = { provider: "offline", profile: { model, profile } };
let calls = 0;

const catalog = [endpoint];
assert.deepEqual(listCapabilities(catalog, "missing"), []);
const [capability] = listCapabilities(catalog, "postcards");
assert.deepEqual(capability.operations, { generate: true, edit: false });
assert.equal(capability.controls.seed.minimum, 41);
assert.equal(capability.defaults.guidance, 4);
assert.equal(capability.unlistedControls, "unknown");
assert.equal(calls, 0);

const system = createImageSystem({ providers: new Map([["offline", {
  async execute({ intent, plan }) {
    calls += 1;
    assert.equal(plan.model.slug, "test-company/postcard-model");
    assert.equal(plan.prompt, "An ink drawing of a lighthouse.");
    assert.equal(plan.targetRatio, 0.75);
    assert.deepEqual(plan.controlInput, intent.versionId
      ? { prompt_strength: 6 }
      : { sample_seed: 41, prompt_strength: 6 });
    if (calls === 1) {
      return {
        artifacts: [{ kind: "image", bytes: Uint8Array.of(4, 2) }],
        submission: "confirmed",
        sentReferenceCount: 0,
        actual: { provider: "offline", model: model.slug, revision: "revision-1" },
        shape: { field: "aspect_ratio", value: "3:4" },
        usage: [{ amount: 20, unit: "ms" }],
        cost: { source: "reported", amount: 2, unit: "credits" },
        details: { outputId: "private-output" },
      };
    }
    if (calls === 2) {
      return {
        artifacts: [],
        submission: "confirmed",
        attempts: [{ outcome: "failed", queuedMs: 100, predictionId: "private-prediction" }],
        actual: { provider: "offline", model: model.slug, revision: "https://provider.invalid/signed?secret=fake" },
        failureCode: "image.provider_failed",
      };
    }
    throw new Error("https://provider.invalid/signed?secret=fake");
  },
}]]) });

const base = {
  runId: "image-first", endpoint, operation: "generate", prompt: "An ink drawing of a lighthouse.",
  requestedSelection: "preset-unavailable", controls: { guidance: 6 }, target: { aspectRatio: 0.75 },
};
const invalid = await system.runImage({ ...base, runId: "https://provider.invalid/private" });
assert.equal(invalid.failure.code, "image.run_id_invalid");
assert.equal(invalid.report.runId, null);
assert.equal(calls, 0);

const unavailable = await system.runImage({ ...base, endpoint: { ...endpoint, provider: "unbound" } });
assert.equal(unavailable.failure.code, "image.endpoint_unavailable");
assert.deepEqual(unavailable.report.submission, { state: "not_sent", count: 0, referenceRoles: null, shape: null });
assert.equal(calls, 0);

const first = await system.runImage(base);
assert.equal(first.ok, true);
assert.deepEqual(first.artifacts[0].bytes, Uint8Array.of(4, 2));
assert.equal(first.report.runId, "image-first");
assert.equal(first.report.selection.requested, "preset-unavailable");
assert.equal(first.report.selection.endpointId, "postcards");
assert.equal(first.report.selection.actual.revision, "revision-1");
assert.equal(first.report.planned.seed, 41);
assert.deepEqual(first.report.submission, {
  state: "confirmed", count: 1, referenceRoles: [], shape: { field: "aspect_ratio", value: "3:4" },
});
assert.deepEqual(first.report.cost, { source: "reported", amount: 2, unit: "credits" });
assert.doesNotMatch(JSON.stringify(first.report), /private-output|lighthouse/);

const second = await system.runImage({ ...base, runId: "image-second", versionId: "held-version" });
assert.equal(second.ok, false);
assert.equal(second.report.outcome, "failed");
assert.equal(second.report.runId, "image-second");
assert.equal(second.report.selection.resolved.revision, "held-version");
assert.equal(second.report.planned.seed, null);
assert.equal(second.report.submission.count, 1);
assert.deepEqual(second.report.attempts, [{ outcome: "failed", queuedMs: 100 }]);
assert.equal(second.report.selection.actual.revision, null);
assert.doesNotMatch(JSON.stringify(second.report), /private-prediction|secret/);
assert.deepEqual(second.report.cost, { source: "unknown", amount: null, unit: null });

const uncertain = await system.runImage({ ...base, runId: "image-uncertain" });
assert.equal(calls, 3);
assert.equal(uncertain.failure.code, "image.submit_unconfirmed");
assert.equal(uncertain.report.submission.count, null);
assert.doesNotMatch(JSON.stringify(uncertain.report), /secret|https/);

let checkpoint = [];
const trackedBinding = { requiresReceipt: () => true, async execute({ recordReceipt }) {
  checkpoint.push("submit");
  if (!(await recordReceipt({ predictionId: "private-run", outputId: "private-output" }))) {
    return { artifacts: [], submission: "confirmed" };
  }
  checkpoint.push("download");
  return { artifacts: [{ kind: "image", bytes: Uint8Array.of(1) }] };
} };
const providers = new Map([["offline", trackedBinding]]);
const untracked = createImageSystem({ providers });
const noHook = await untracked.runImage(base);
assert.equal(noHook.failure.code, "image.receipt_required");
assert.deepEqual(checkpoint, []);
const unpaidPlan = await untracked.previewImage(base);
assert.equal(unpaidPlan.ok, true);
const noPreparedHook = await untracked.runPreparedImage(unpaidPlan);
assert.equal(noPreparedHook.failure.code, "image.receipt_required");
assert.deepEqual(checkpoint, []);

const ack = (accept) => createImageSystem({ providers, async recordReceipt(run, receipt) {
  assert.equal(run.runId, base.runId);
  assert.equal(receipt.outputId, "private-output");
  await Promise.resolve();
  checkpoint.push("receipt");
  return accept;
} });
const failedReceipt = await ack(false).runImage(base);
assert.equal(failedReceipt.failure.code, "image.receipt_unacknowledged");
assert.deepEqual(checkpoint, ["submit", "receipt"]);
checkpoint = [];
const tracked = ack(true);
const trackedPreview = await tracked.previewImage(base);
assert.equal(trackedPreview.ok, true);
assert.deepEqual(checkpoint, []);
const recorded = await tracked.runPreparedImage(trackedPreview);
assert.equal(recorded.ok, true);
assert.deepEqual(checkpoint, ["submit", "receipt", "download"]);
assert.doesNotMatch(JSON.stringify(recorded.report), /private-output|private-run/);

const editEndpoint = {
  provider: "offline",
  profile: {
    model: { ...model, canEdit: true },
    profile: {
      ...profile,
      operation: "edit",
      promptStrategy: "instruction_edit",
      referencePolicy: { ...profile.referencePolicy, allowedRoles: ["identity"], requiredRoles: ["identity"] },
    },
  },
};
let edits = 0;
let preparations = 0;
const editor = createImageSystem({ safetyCheckerDisabled() {
  preparations += 1;
  return false;
}, providers: new Map([["offline", {
  async execute({ intent, plan }) {
    edits += 1;
    assert.deepEqual(plan.sentReferences.map(({ role }) => role), ["identity"]);
    assert.deepEqual([...plan.references[0]], [7, 8]);
    assert.equal(plan.sentReferences[0], intent.references[0]);
    return {
      artifacts: [{ kind: "image", bytes: Uint8Array.of(8, 7) }],
      sentReferenceCount: 1,
    };
  },
}]]) });
const edit = { ...base, endpoint: editEndpoint, operation: "edit" };
const missingReference = await editor.runImage(edit);
assert.equal(missingReference.failure.code, "image_profile.required_reference_missing");
const refusedPreview = await editor.previewImage(edit);
assert.deepEqual(refusedPreview.planRefusal, missingReference.planRefusal);
assert.equal(refusedPreview.report.submission.state, "not_sent");
assert.equal(edits, 0);
const edited = await editor.runImage({ ...edit, references: [{ role: "identity", bytes: Uint8Array.of(7, 8) }] });
assert.equal(edited.ok, true);
assert.deepEqual(edited.report.planned.referenceRoles, ["identity"]);
assert.deepEqual(edited.report.submission.referenceRoles, ["identity"]);
assert.equal(edits, 1);

const sourceBytes = Uint8Array.of(7, 8);
const preparesBeforePreview = preparations;
const executionPolicy = { startupBudgetMs: 30_000, renderBudgetMs: 45_000, maxStartupRetries: 2 };
const readyEdit = await editor.previewImage({
  ...edit,
  policy: { references: "require_all", providerInputs: "strict" },
  executionPolicy,
  references: [{ role: "identity", bytes: sourceBytes }],
});
assert.equal(readyEdit.ok, true);
assert.equal(readyEdit.plan.policy.references, "require_all");
assert.equal(readyEdit.plan.policy.providerInputs, "strict");
assert.deepEqual(readyEdit.intent.executionPolicy, executionPolicy);
assert.equal(readyEdit.plan.sentReferences[0], readyEdit.intent.references[0]);
assert.equal(edits, 1);
await assert.rejects(system.runPreparedImage(readyEdit), TypeError);
await assert.rejects(editor.runPreparedImage({ ...readyEdit }), TypeError);

sourceBytes[0] = 0;
for (let index = 0; index < 2; index += 1) {
  const pass = await editor.runPreparedImage(readyEdit);
  assert.equal(pass.ok, true);
  assert.equal(pass.report.planned.seed, readyEdit.seed);
  assert.equal(pass.report.submission.count, 1);
  assert.deepEqual(pass.report.submission.referenceRoles, ["identity"]);
}
assert.equal(preparations, preparesBeforePreview + 1);
assert.equal(edits, 3);

const routedEndpoint = { ...endpoint, profile: { model: { ...model, canEdit: true, editKind: "none" }, profile } };
const routedEdit = {
  ...base,
  endpoint: routedEndpoint,
  operation: "edit",
  references: [{ role: "identity", bytes: Uint8Array.of(7, 8) }],
};
const routing = createImageSystem({
  providers: new Map([["offline", {
    async execute({ operation }) {
      assert.equal(operation, "edit");
      return { artifacts: [{ kind: "image", bytes: Uint8Array.of(8, 7) }] };
    },
  }]]),
  allowsOperationOverride: (candidate, operation) => candidate.profile.profile.id === profile.id && operation === "edit",
});
assert.equal((await untracked.previewImage(routedEdit)).failure.code, "image.operation_unsupported");
const routedPreview = await routing.previewImage(routedEdit);
assert.equal(routedPreview.ok, true);
assert.equal(routedPreview.plan.dimensionFacts.operation, "generate");
assert.deepEqual(routedPreview.plan.sentReferences.map(({ role }) => role), ["identity"]);
const routed = await routing.runPreparedImage(routedPreview);
assert.equal(routed.ok, true);
assert.equal(routed.report.operation, "edit");
assert.equal((await routing.previewImage({ ...routedEdit, references: [] })).failure.code, "image.reference_required");
assert.equal((await routing.previewImage({ ...routedEdit, endpoint })).failure.code, "image.operation_unsupported");
const ineligible = { ...routedEndpoint, profile: { ...routedEndpoint.profile, model: { ...routedEndpoint.profile.model, canGenerate: false } } };
assert.equal((await routing.previewImage({ ...routedEdit, endpoint: ineligible })).failure.code, "image.operation_unsupported");

const pinnedModel = { ...model, probedVersionId: "revision-1" };
const pinnedRequest = {
  runId: "pinned-postcard",
  provider: "offline",
  model: pinnedModel,
  versionId: "revision-1",
  operation: "generate",
  payload: { prompt: "  Private, already compiled.  ", controlInput: { sample_seed: 0 } },
};
let pinnedCalls = 0;
const pinned = createImageSystem({
  providers,
  pinnedProviders: new Map([["offline", async (request) => {
    pinnedCalls += 1;
    assert.equal(request.model, pinnedModel);
    assert.equal(request.versionId, "revision-1");
    assert.deepEqual(request.payload, {
      prompt: "  Private, already compiled.  ",
      controlInput: { sample_seed: 0 },
    });
    return { artifacts: [{ kind: "image", bytes: Uint8Array.of(3) }] };
  }]]),
});
const stalePin = await pinned.runPinnedImage({ ...pinnedRequest, versionId: "older-revision" });
assert.equal(stalePin.failure.code, "image.version_unpinned");
assert.equal(stalePin.report.submission.state, "not_sent");
for (const missingVersion of [null, undefined]) {
  const noPin = await pinned.runPinnedImage({
    ...pinnedRequest,
    model: { ...pinnedModel, probedVersionId: null },
    versionId: missingVersion,
  });
  assert.equal(noPin.failure.code, "image.version_unpinned");
  assert.equal(noPin.report.submission.state, "not_sent");
  assert.equal(noPin.report.selection.resolution, "unresolved");
}
const missingPinnedBinding = await untracked.runPinnedImage(pinnedRequest);
assert.equal(missingPinnedBinding.failure.code, "image.endpoint_unavailable");
assert.equal(pinnedCalls, 0);

const pinnedResult = await pinned.runPinnedImage(pinnedRequest);
assert.equal(pinnedResult.ok, true);
assert.equal(pinnedCalls, 1);
assert.equal(pinnedResult.report.selection.resolved.revision, "revision-1");
assert.equal(pinnedResult.report.planned, null);
assert.equal(pinnedResult.report.submission.count, 1);
assert.doesNotMatch(JSON.stringify(pinnedResult.report), /already compiled|sample_seed/);
