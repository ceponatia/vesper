import tseslint from "typescript-eslint";
import config from "./eslint.config.mjs";

// Keep the same rules and boundary zones. The import plugin's TS resolver can
// discover tsconfigs separately from the parser, so omit it here too.
const syntaxOnly = config.map((entry) => {
  const resolver = entry.settings?.["import/resolver"];
  if (!resolver?.typescript) return entry;
  const otherResolvers = Object.fromEntries(
    Object.entries(resolver).filter(([name]) => name !== "typescript"),
  );
  return { ...entry, settings: { ...entry.settings, "import/resolver": otherResolvers } };
});

const preflightConfig = [
  ...syntaxOnly,
  {
    ...tseslint.configs.disableTypeChecked,
    files: ["**/*.{ts,tsx}"],
  },
];

export default preflightConfig;
