import { imageWorkflowDefaultUpdateSchema } from "@/contracts/images/image-workflow-defaults";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { readImageWorkflowDefaults, writeImageWorkflowDefault } from "@/server/images/image-workflow-defaults";

export const GET = withOwnerAdmin(async () => jsonOk(await readImageWorkflowDefaults()));

export const PATCH = withOwnerAdmin(async (_user, req) => {
  const body = await readBody(req, imageWorkflowDefaultUpdateSchema);
  if (!body.ok) return body.response;
  const problem = await writeImageWorkflowDefault(body.value);
  return problem ? jsonError("image_default.ineligible", problem, 400) : jsonOk(await readImageWorkflowDefaults());
});
