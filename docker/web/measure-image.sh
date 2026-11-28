#!/usr/bin/env bash
# Measure the exact same exported root filesystem before and after gzip.
set -euo pipefail

image=${1:?usage: measure-image.sh IMAGE}
tmp=$(mktemp -d)
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm "$container" >/dev/null; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
container=$(docker create "$image")
docker export "$container" > "$tmp/rootfs.tar"
expanded=$(wc -c < "$tmp/rootfs.tar")
compressed=$(gzip -1 -n -c "$tmp/rootfs.tar" | wc -c)
printf 'Image: %s\nUncompressed root filesystem tar: %s bytes\nGzip-compressed root filesystem tar: %s bytes\n' \
  "$image" "$expanded" "$compressed"

docker run --rm --network none --entrypoint sh "$image" -ec '
  echo "Largest /app categories (MiB):"
  du -m -d 1 /app | sort -rn | head -15
  echo "Largest Next output categories (MiB):"
  du -m -d 1 /app/apps/web/.next | sort -rn | head -20
  echo "Largest Next server output categories (MiB):"
  du -m -d 1 /app/apps/web/.next/server | sort -rn | head -15
  echo "Next server source map bytes:"
  find /app/apps/web/.next/server -type f -name "*.map" -printf "%s\n" |
    awk "{ total += \$1 } END { printf \"%d\\n\", total }"
  echo "Largest pnpm packages (MiB):"
  du -m -d 1 /app/node_modules/.pnpm | sort -rn | head -15
'
