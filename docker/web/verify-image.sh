#!/usr/bin/env bash
# Run the actual Fly release and startup entrypoints on disposable services.
set -euo pipefail

image=${1:?usage: verify-image.sh IMAGE}
prefix=vesper-packaging-$$
network=$prefix
volume=$prefix-data
db=$prefix-postgres
web=$prefix-web
database_url=postgresql://vesper:packaging-db-only@postgres/vesper_packaging
auth_url=http://127.0.0.1:8080
auth_secret=packaging-check-dummy-secret-not-for-live-use
dev_password=packaging-check-dummy-password
cleanup() {
  status=$?
  if (( status != 0 )); then
    for container in "$web" "$db"; do
      if docker inspect "$container" >/dev/null 2>&1; then
        docker logs "$container" 2>&1 || true
      fi
    done
  fi
  docker rm -fv "$web" "$db" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Inspect the final image, not the build tree. Print only paths on failure.
docker run --rm -i --network none --entrypoint sh "$image" -es <<'SH'
  test "$DATA_ROOT" = /app/data
  test -z "$(find /app/data -mindepth 1 -print -quit)"
  for path in scripts/web.mjs scripts/db-migrate.ts scripts/db-hardening.ts scripts/db-seed.ts \
    scripts/auth-unlock.ts scripts/chat-trace.ts drizzle/meta/_journal.json \
    apps/web/.next/BUILD_ID apps/web/.next/required-server-files.json; do
    test -s "$path"
  done
  test -n "$(find drizzle -name '*.sql' -print -quit)"
  test -n "$(find apps/web/.next/server -type f -print -quit)"
  test -n "$(find apps/web/.next/static -type f -print -quit)"
  for path in apps/web/.next/cache apps/web/.next/dev apps/web/.next/build drizzle/meta/0000_snapshot.json \
    .agents .codex .pnpmfile.cjs docs docker scripts/eval scripts/trial vitest.config.ts eslint.config.mjs \
    packages/image-system/fixtures packages/image-sd/deployment; do
    test ! -e "$path"
  done
  leaked=$(find /app -name node_modules -prune -o \( \
    -name '.env' -o -name '.env.*' -o -name '*.test.*' -o -name '*.spec.*' \
    -o -name __tests__ -o -name __snapshots__ -o -name __mocks__ \
    -o -name test-support -o -name 'test-support.*' -o -name '*-test-fixtures.*' \
    -o -name '*_snapshot.json' -o -name vitest.config.ts \) -print)
  test -z "$leaked" || { printf 'Unexpected packaged files:\n%s\n' "$leaked" >&2; exit 1; }
  test ! -e node_modules/.bin/vitest
  test ! -e apps/web/node_modules/.bin/vitest
  test ! -e node_modules/.bin/eslint
  test ! -e node_modules/.bin/drizzle-kit
  if find node_modules/.pnpm -maxdepth 1 -type d \
      \( -name 'vitest@*' -o -name '@vitest+*' -o -name 'jsdom@*' -o -name 'drizzle-kit@*' \) -print | grep .; then
    echo "Test or migration-authoring packages leaked through the production dependency graph" >&2
    exit 1
  fi
  test -x node_modules/.bin/tsx
  echo "Final image content assertions passed"
SH

docker run --rm -i --network none --entrypoint node "$image" --input-type=module - <<'JS'
import { createRequire } from "node:module";
const requireFromApp = createRequire("/app/apps/web/package.json");
const sharp = requireFromApp("sharp");
const rendered = await sharp({
  create: { width: 1, height: 1, channels: 3, background: "white" },
}).webp().toBuffer();
if (!rendered.length || typeof requireFromApp("pg").Pool !== "function") {
  throw new Error("could not load the packaged image and PostgreSQL runtime dependencies");
}
console.log("Packaged native sharp WebP encoding and pg loads passed");
JS

docker network create --internal "$network" >/dev/null
docker volume create "$volume" >/dev/null
docker run -d --name "$db" --network "$network" --network-alias postgres \
  -e POSTGRES_USER=vesper -e POSTGRES_PASSWORD=packaging-db-only -e POSTGRES_DB=vesper_packaging \
  pgvector/pgvector:pg17 >/dev/null

for attempt in {1..30}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U vesper -d vesper_packaging >/dev/null; then
    break
  fi
  if (( attempt == 30 )); then
    echo "Disposable pgvector database failed to start" >&2
    exit 1
  fi
  sleep 1
done

db_env=(-e "DATABASE_URL=$database_url")
auth_env=(-e "BETTER_AUTH_SECRET=$auth_secret" -e "BETTER_AUTH_URL=$auth_url" -e "DEV_PASSWORD=$dev_password")
docker run --rm --network "$network" "${db_env[@]}" "$image" pnpm -w run db:migrate
docker exec "$db" psql -v ON_ERROR_STOP=1 -qtAX -U vesper -d vesper_packaging -c "
  SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'images_path_canonical_by_kind')
     AND EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations);
" | grep -x 't'
echo "Release migration, pgvector, and storage path constraint passed"

# Also exercises the one documented operator command that needs the Harbor
# House fixture/transitive TypeScript app source. No provider keys or egress.
docker run --rm --network "$network" "${db_env[@]}" "${auth_env[@]}" "$image" pnpm -w run db:seed
docker run --rm --network "$network" "${db_env[@]}" "${auth_env[@]}" "$image" pnpm -w run trace:chat --help
docker run --rm --network "$network" "${db_env[@]}" "${auth_env[@]}" "$image" pnpm -w run auth:unlock player@vesper.local --minutes 1

# Put a tiny test PNG on the volume, not in the image. Use the same mount path
# and default CMD as Fly. Tests reach the HTTP server only inside the container.
docker run --rm -i --network none --mount "type=volume,src=$volume,dst=/app/data" \
  --entrypoint node "$image" --input-type=module - <<'JS'
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
const requireFromApp = createRequire("/app/apps/web/package.json");
await mkdir("/app/data/admin-files", { recursive: true });
await requireFromApp("sharp")({
  create: { width: 1, height: 1, channels: 3, background: "white" },
}).png().toFile("/app/data/admin-files/packaging.png");
JS

docker run -d --name "$web" --network "$network" "${db_env[@]}" "${auth_env[@]}" \
  --mount "type=volume,src=$volume,dst=/app/data" "$image" >/dev/null
docker exec -i -e "PACKAGING_PASSWORD=$dev_password" "$web" node --input-type=module - <<'JS'
import assert from "node:assert/strict";

const origin = "http://127.0.0.1:8080";
const get = (path, options) => fetch(origin + path, {
  redirect: "manual", signal: AbortSignal.timeout(5_000), ...options,
});

let page;
for (let attempt = 0; attempt < 30; attempt += 1) {
  page = await get("/sign-in").catch(() => undefined);
  if (page) break;
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
assert.equal(page?.status, 200, "sign-in page should load from the Fly startup command");
const html = await page.text();
const generatedAsset = html.match(/(?:src|href)="(\/_next\/static\/[^"]+)"/)?.[1];
assert.ok(generatedAsset, "sign-in HTML should reference an emitted asset");
const asset = await get(generatedAsset.replaceAll("&amp;", "&"));
assert.equal(asset.status, 200, "generated static asset");
assert.ok((await asset.arrayBuffer()).byteLength > 0, "static asset must not be empty");

const preview = "/api/admin/self/files/preview?path=packaging.png";
assert.equal((await get(preview)).status, 401, "private Files API should require authentication");
const signIn = await get("/api/auth/sign-in/email", {
  method: "POST",
  headers: { "content-type": "application/json", origin },
  body: JSON.stringify({ email: "player@vesper.local", password: process.env.PACKAGING_PASSWORD }),
});
assert.equal(signIn.status, 200, "auth session issued by the packaged app and database");
const cookie = signIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
assert.ok(cookie, "auth must return a session cookie");
const mounted = await get(preview, { headers: { cookie } });
assert.equal(mounted.status, 200, "admin Files preview reads mounted data");
assert.equal(mounted.headers.get("content-type"), "image/png");
assert.equal(mounted.headers.get("x-content-type-options"), "nosniff");
assert.ok((await mounted.arrayBuffer()).byteLength > 8, "mounted image must not be empty");
const escape = await get("/api/admin/self/files/preview?path=..%2Fpackage.json", { headers: { cookie } });
assert.equal(escape.status, 400, "Files path must remain inside the mounted managed directory");

console.log("Fly startup, sign-in, generated assets, and mounted Files access with guards passed");
JS
