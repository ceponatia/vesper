import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { decodeVideoSpool } from "./legacy-spool";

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
