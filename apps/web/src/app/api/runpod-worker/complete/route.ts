import { z } from "zod";
import type { NextRequest } from "next/server";
import { jsonError, jsonOk, readBody } from "@/server/api";
import { importRunpodJob, runpodConfig, validWorkerToken } from "@/server/runpod";

export const runtime = "nodejs";
const notification = z.object({ name: z.string().regex(/^vesper-d485-[a-f0-9-]{36}$/), id: z.uuid() });

// This is a machine callback, not an admin action or an ingress for media.
// It can only settle the matching active worker's already-rendered result.
export async function POST(req: NextRequest) {
  const token = req.headers.get("authorization");
  if (!token || token.length !== 71) return jsonError("not_found", "not found", 404);
  try {
    const config = runpodConfig();
    if (!config) return jsonError("not_found", "not found", 404);
    const body = await readBody(req, notification, { maxBytes: 300 });
    if (!body.ok) return body.response;
    const { name, id } = body.value;
    if (!validWorkerToken(config, name, token)) return jsonError("not_found", "not found", 404);
    const result = await importRunpodJob(id, name);
    return result.confirmed
      ? jsonOk({ ok: true })
      : jsonError("import_unconfirmed", "The result was saved but the worker did not acknowledge it.", 502);
  } catch {
    return jsonError("import_unconfirmed", "Could not confirm the worker result.", 502);
  }
}
