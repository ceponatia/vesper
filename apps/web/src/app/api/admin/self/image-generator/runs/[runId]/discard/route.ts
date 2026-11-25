import { z } from "zod";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { discardFailedWiroGeneratorRun } from "@/server/images";

const bodySchema = z.object({ confirmed: z.literal(true) });

export const POST = withOwnerAdmin<{ runId: string }>(async (user, req, ctx) => {
  const body = await readBody(req, bodySchema);
  if (!body.ok) return body.response;
  const { runId } = await ctx.params;
  const result = await discardFailedWiroGeneratorRun(runId, user.id);
  switch (result) {
    case "discarded":
      return jsonOk({ ok: true });
    case "not_found":
      return jsonError("not_found", "Run not found.", 404);
    case "ineligible":
      return jsonError("wiro_discard_ineligible", "Only failed Wiro runs with retained task files can be discarded.", 409);
    case "unconfirmed":
      return jsonError("wiro_discard_unconfirmed", "Wiro cleanup or history removal is unconfirmed. Reload the run or try again.", 409);
  }
});
