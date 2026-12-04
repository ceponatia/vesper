import { jsonOk, withUser } from "@/server/api";
import { listPlaytestFixtures } from "@/server/engine";

export const GET = withUser(async () => jsonOk({ fixtures: listPlaytestFixtures() }));
