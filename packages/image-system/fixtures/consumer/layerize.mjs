import assert from "node:assert/strict";
import { runWiroLayerize } from "@vesper/image-system/server/layerize";

// The consumer owns the transport and decoder. Sentinel bytes let this fixture
// assert that the operation returns the exact files it read, with no storage.
const source = Uint8Array.of(91);
const base = Uint8Array.of(15, 16);
const lower = Uint8Array.of(26, 27);
const upper = Uint8Array.of(37, 38);
const origin = "https://provider.invalid/synthetic-task";
const baseUrl = `${origin}/base.jpeg`;
const lowerUrl = `${origin}/lower.png`;
const upperUrl = `${origin}/upper.png`;
const manifestUrl = `${origin}/layers.json`;
const data = [
  { url: upperUrl, z_index: 2, bounding_box: { absolute: [40, 20, 60, 30] } },
  { url: baseUrl, z_index: 0 },
  { url: lowerUrl, z_index: 1, bounding_box: { absolute: [2, 5, 10, 11] }, name: "Lower" },
];
const outputs = [
  { url: upperUrl, name: "upper.png", contenttype: "image/png", size: String(upper.byteLength) },
  { url: lowerUrl, name: "lower.png", contenttype: "image/png" },
  { url: manifestUrl, name: "layers.json", contenttype: "application/json" },
  { url: baseUrl, name: "base.jpeg", contenttype: "image/jpeg" },
];
const predictionId = "offline-task";
const task = { ok: true, predictionId, outputs };
const jpeg = { format: "jpeg", width: 512, height: 512, hasAlpha: false, pages: 1, orientation: 1 };
const png = { ...jpeg, format: "png", hasAlpha: true };
const rasters = new Map([
  [source, png],
  [base, jpeg],
  [lower, { ...png, width: 8, height: 6 }],
  [upper, { ...png, width: 20, height: 10 }],
]);
const withUpper = (changes) => ({ data: [{ ...data[0], ...changes }, ...data.slice(1)] });

function fixture({ manifest = { data }, taskResult = task, missing, rasterInfo = rasters } = {}) {
  const events = [];
  const bytesByUrl = new Map([
    [manifestUrl, new TextEncoder().encode(JSON.stringify(manifest))],
    [baseUrl, base], [lowerUrl, lower], [upperUrl, upper],
  ]);
  return {
    events,
    binding: {
      async runTask(path, body) {
        events.push("submitted");
        assert.equal(path, "bytedance/seedream-5-5-layerize");
        assert.equal(body.getAll("inputImage").length, 1);
        const input = body.get("inputImage");
        assert.equal(input.type, "image/png");
        assert.deepEqual(new Uint8Array(await input.arrayBuffer()), source);
        assert.equal(body.get("resolution"), "1k");
        assert.equal(body.get("maxLayers"), "3");
        assert.equal(body.get("prompt"), "Separate both objects");
        return taskResult;
      },
      async downloadFile(url, signal, maxBytes) {
        events.push(url);
        assert.equal(signal.aborted, false);
        assert.equal(maxBytes, url === manifestUrl ? 1024 * 1024 : 32 * 1024 * 1024);
        return url === missing ? null : bytesByUrl.get(url) ?? null;
      },
      async inspectRaster(bytes) {
        return rasterInfo.get(bytes) ?? null;
      },
    },
  };
}

const request = { source, prompt: "  Separate both objects " };
const complete = fixture();
assert.deepEqual(await runWiroLayerize(request, complete.binding), {
  ok: true,
  predictionId,
  result: {
    canvas: { width: 512, height: 512 },
    base: { bytes: base, format: "jpeg", width: 512, height: 512 },
    layers: [
      { file: { bytes: lower, format: "png", width: 8, height: 6 }, placement: { x: 2, y: 5, width: 8, height: 6, order: 1, name: "Lower" } },
      { file: { bytes: upper, format: "png", width: 20, height: 10 }, placement: { x: 40, y: 20, width: 20, height: 10, order: 2 } },
    ],
  },
});
assert.deepEqual(complete.events, ["submitted", manifestUrl, baseUrl, lowerUrl, upperUrl]);

const invalid = fixture();
assert.deepEqual(await runWiroLayerize({ ...request, maxOutputs: 101 }, invalid.binding), { ok: false, reason: "invalid_request" });
assert.deepEqual(await runWiroLayerize({ ...request, source: lower }, invalid.binding), { ok: false, reason: "invalid_source" });
assert.deepEqual(invalid.events, []);

for (const [label, options] of [
  ["unknown manifest key", { manifest: { data, unexpected: true } }],
  ["wrong file with matching basename", { manifest: withUpper({ url: "https://other.invalid/upper.png" }) }],
  ["duplicate stacking order", { manifest: withUpper({ z_index: 1 }) }],
  ["raster and bounds differ", { manifest: withUpper({ bounding_box: { absolute: [40, 20, 61, 30] } }) }],
  ["bounds leave the canvas", { manifest: withUpper({ bounding_box: { absolute: [500, 20, 520, 30] } }) }],
  ["wrong byte count", { taskResult: { ...task, outputs: [{ ...outputs[0], size: "9" }, ...outputs.slice(1)] } }],
  ["missing layer bytes", { missing: upperUrl }],
  ["unreadable layer bytes", { rasterInfo: new Map([...rasters, [upper, null]]) }],
  ["layer has no alpha", { rasterInfo: new Map([...rasters, [upper, { ...png, width: 20, height: 10, hasAlpha: false }]]) }],
]) {
  const bad = fixture(options);
  assert.deepEqual(await runWiroLayerize(request, bad.binding), { ok: false, reason: "invalid_output", predictionId }, label);
  assert.equal(bad.events.filter((event) => event === "submitted").length, 1, label);
}

const declined = fixture({ taskResult: { ok: false, predictionId, error: "Receipt rejected", receiptUnacknowledged: true } });
assert.deepEqual(await runWiroLayerize(request, declined.binding), {
  ok: false, reason: "provider_failed", predictionId, error: "Receipt rejected", receiptUnacknowledged: true,
});
assert.deepEqual(declined.events, ["submitted"]);
