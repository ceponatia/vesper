// Better Auth's optional test and schema-generation peers otherwise become
// part of the frozen production graph, even with pnpm install --prod. Vesper
// does not use those Better Auth features and retains both tools as direct
// dev dependencies for its own CI and migrations authoring.
module.exports = {
  hooks: {
    readPackage(manifest) {
      if (manifest.name !== "better-auth") return manifest;
      for (const name of ["drizzle-kit", "vitest"]) {
        if (manifest.peerDependenciesMeta?.[name]?.optional === true) {
          delete manifest.peerDependenciesMeta[name];
          delete manifest.peerDependencies?.[name];
        }
      }
      return manifest;
    },
  },
};
