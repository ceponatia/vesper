import { jsonError, withOwnerAdmin } from "@/server/api";

const retired = withOwnerAdmin(async () => jsonError("runpod_retired", "The Runpod worker has been retired. Use Video Lab.", 410));
export const GET = retired;
export const POST = retired;
