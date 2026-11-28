#!/usr/bin/env bash
# Assemble the Fly filesystem outside /app. Nothing omitted here is ever
# copied into the runner image (including in earlier layers).
set -euo pipefail

target=${1:?usage: stage-runtime.sh TARGET}
mkdir -p "$target"/{apps/web,drizzle/meta,packages,scripts/fixtures}

# Runtime install continues to use the repository's frozen workspace graph.
cp package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs tsconfig{,.base}.json "$target/"
cp apps/web/{package.json,next.config.ts,tsconfig.json} "$target/apps/web/"
for package in packages/*/package.json; do
  mkdir -p "$target/${package%/*}"
  cp "$package" "$target/$package"
done

# The checked-in operational commands that are meant to run on Fly. The
# Harbor House data is the documented seed's input, not a regression fixture.
cp scripts/{web.mjs,db-migrate.ts,db-hardening.ts,db-seed.ts,auth-unlock.ts,chat-trace.ts} "$target/scripts/"
cp scripts/fixtures/harbor-house.ts "$target/scripts/fixtures/"
cp drizzle/*.sql "$target/drizzle/"
cp drizzle/meta/_journal.json "$target/drizzle/meta/"

# Next's production server and assets need neither the build caches, build
# pipeline output, nor generated validation types. Keep all runtime manifests.
mkdir -p "$target/apps/web/.next"
tar -C apps/web/.next --exclude='./cache' --exclude='./build' \
  --exclude='./diagnostics' --exclude='./types' --exclude='./dev' \
  --exclude='./trace*' --exclude='*.tsbuildinfo' -cf - . \
  | tar -C "$target/apps/web/.next" -xf -
if [[ -d apps/web/public ]]; then
  cp -a apps/web/public "$target/apps/web/"
fi

# The operator commands reach the app's source through its tsx alias, and the
# workspace packages publish TypeScript source as their public runtime entry.
# Restrict the copy to these source trees and omit colocated test-only files.
copy_source() {
  mkdir -p "$target/$1"
  tar -C "$1" --exclude='*.test.*' --exclude='*.spec.*' \
    --exclude='__tests__' --exclude='__snapshots__' --exclude='__mocks__' \
    --exclude='test' --exclude='tests' --exclude='e2e' \
    --exclude='test-support' --exclude='test-support.*' --exclude='*-test-fixtures.*' \
    --exclude='./contracts/affordances/domains/foot/fixtures.ts' -cf - . \
    | tar -C "$target/$1" -xf -
}
copy_source apps/web/src
for source in packages/*/src; do
  copy_source "$source"
done
