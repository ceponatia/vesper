# Stable Diffusion

- Own SD recipes, versioned workflow and deployment contracts, training
  manifests, and evaluation fixtures. Preserve reproducibility by keeping
  workflow versions, recipe settings, and dataset fingerprints traceable.
- Keep TypeScript recipes and contracts browser/server portable; consume only
  browser-safe [image-system exports](../image-system/README.md). Keep renderer
  implementation under `deployment/`. App image selection, credentials, and
  provider dispatch do not belong in this package.

See the [package README](README.md) and [workflow deployment reference](deployment/README.md).
