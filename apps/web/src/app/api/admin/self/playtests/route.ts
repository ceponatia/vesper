import { z } from "zod";
import { jsonError, jsonOk, readBody, withOwnerAdmin } from "@/server/api";
import { findPlaytestFixture, listPlaytestFixtures, playtestsEnabled, startPlaytest } from "@/server/engine";

const startSchema = z.object({ fixtureId: z.string().min(1).max(80) }).strict();

export const GET = withOwnerAdmin(async () =>
  playtestsEnabled() ? jsonOk({ fixtures: listPlaytestFixtures() }) : jsonError("not_found", "not found", 404),
);

export const POST = withOwnerAdmin(async (user, req) => {
  if (!playtestsEnabled()) return jsonError("not_found", "not found", 404);
  const body = await readBody(req, startSchema);
  if (!body.ok) return body.response;
  const fixture = findPlaytestFixture(body.value.fixtureId);
  if (!fixture) return jsonError("not_found", "scenario not found", 404);
  return jsonOk(await startPlaytest(user.id, fixture), 201);
});
