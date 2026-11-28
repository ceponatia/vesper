#!/usr/bin/env bash
# Measure the image as Docker stores it, including its shared base layers.
set -euo pipefail

image=${1:?usage: measure-image.sh IMAGE}
expanded=$(docker image inspect --format '{{.Size}}' "$image")
compressed=$(docker image save "$image" | gzip -1 -n | wc -c)
printf 'Image: %s\nUncompressed Docker layers: %s bytes\nGzip-compressed Docker archive: %s bytes\n' \
  "$image" "$expanded" "$compressed"

docker run --rm --entrypoint sh "$image" -ec '
  echo "Largest /app categories (MiB):"
  du -m -d 1 /app | sort -rn | head -15
  du -m -d 1 /app/apps/web /app/apps/web/.next | sort -rn | head -20
  echo "Largest pnpm packages (MiB):"
  du -m -d 1 /app/node_modules/.pnpm | sort -rn | head -15
'
