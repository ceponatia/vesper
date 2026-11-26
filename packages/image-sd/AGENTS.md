# Stable Diffusion

- Own SD recipes, versioned workflow and deployment contracts, training
  manifests, and evaluation fixtures. Preserve reproducibility by keeping
  workflow versions, recipe settings, and dataset fingerprints traceable.
- Keep SD profiles and renders on the shared image path. Assemble provider IO
  in the app, with credentials resolved by its runtime. Keep
  `@vesper/image-replicate` out of this package's dependencies.

See the [package README](README.md) and [workflow deployment reference](deployment/README.md).
