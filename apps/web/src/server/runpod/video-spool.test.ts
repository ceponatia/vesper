import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { decodeVideoSpool, presignVideoSpool } from "./video-spool";

afterEach(() => { vi.unstubAllEnvs(); });

it("issues a create-only ticket for one private output object, with no storage credential chain", async () => {
  vi.stubEnv("VESPER_RUNPOD_SPOOL_BUCKET", "");
  const id = randomUUID();
  await expect(presignVideoSpool(id)).rejects.toMatchObject({ code: "spool_unconfigured" });
  vi.stubEnv("VESPER_RUNPOD_SPOOL_BUCKET", "sample-private-spool");
  vi.stubEnv("VESPER_RUNPOD_SPOOL_REGION", "us-east-1");
  vi.stubEnv("VESPER_RUNPOD_SPOOL_ACCESS_KEY", "fixture-key");
  vi.stubEnv("VESPER_RUNPOD_SPOOL_SECRET_KEY", "fixture-secret");
  const url = new URL(await presignVideoSpool(id));
  expect(url.host).toBe("sample-private-spool.s3.us-east-1.amazonaws.com");
  expect(url.pathname).toBe(`/runpod-video-spool/v1/${id}.bin`);
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host;if-none-match");
  expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
  expect(url.toString()).not.toContain("fixture-secret");
});

it("publishes only the requested MP4 with the matching checksum", () => {
  const id = randomUUID();
  const bytes = Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0, 0, 0]);
  const metrics = { workflowSha256: "0".repeat(64), revision: "0".repeat(40), seeds: [4], executionMs: 1 };
  const header = Buffer.from(JSON.stringify({
    jobId: id, sha256: createHash("sha256").update(bytes).digest("hex"), metrics,
  }));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  const buffer = Buffer.concat([size, header, bytes]);
  expect(decodeVideoSpool(buffer, id)).toEqual({ bytes, metrics });
  expect(() => decodeVideoSpool(buffer, randomUUID())).toThrow();
  buffer[buffer.length - 1] = 1;
  expect(() => decodeVideoSpool(buffer, id)).toThrow();
});
