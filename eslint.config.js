import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Layering (ADR-001): imports point inwards only. The domain knows no other layer and no framework, use cases know the
// domain and their ports, adapters never reach into the web layer.
const FRAMEWORKS = ["fastify", "pino", "@opentelemetry/api"];
const ENTRY_POINTS = ["**/config.js", "**/main.js"];

const layerPaths = (...layers) => layers.flatMap((layer) => [`**/${layer}/**`, `../${layer}`, `../../${layer}`]);

/** An import restriction for the files of one layer: forbidden frameworks plus forbidden relative targets. */
function restrictImports({ frameworks = [], frameworkMessage, targets, message }) {
  return {
    "no-restricted-imports": [
      "error",
      {
        paths: frameworks.map((name) => ({ name, message: frameworkMessage })),
        patterns: [{ group: targets, message }],
      },
    ],
  };
}

export default defineConfig(
  { ignores: ["node_modules/", "dist/", "coverage/", "reports/", "helm/"] },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
  },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }],
    },
  },
  {
    files: ["src/domain/**/*.ts"],
    rules: restrictImports({
      frameworks: FRAMEWORKS,
      frameworkMessage: "The domain is pure: no framework or driver.",
      targets: [...layerPaths("usecases", "adapters", "web"), ...ENTRY_POINTS],
      message: "The domain imports nothing from outer layers.",
    }),
  },
  {
    files: ["src/usecases/**/*.ts"],
    rules: restrictImports({
      frameworks: FRAMEWORKS,
      frameworkMessage: "Use cases depend on ports, not on frameworks.",
      targets: [...layerPaths("adapters", "web"), ...ENTRY_POINTS],
      message: "Use cases import only the domain and their ports.",
    }),
  },
  {
    files: ["src/adapters/**/*.ts"],
    rules: restrictImports({
      targets: [...layerPaths("web"), "**/main.js"],
      message: "Adapters do not import the web layer.",
    }),
  },
  {
    files: ["tests/**/*.ts"],
    // Bodies parsed from JSON are untyped, and the tests read them as they are.
    rules: Object.fromEntries(
      ["assignment", "member-access", "argument", "call", "return"]
        .map((kind) => [`@typescript-eslint/no-unsafe-${kind}`, "off"])
        .concat([["@typescript-eslint/no-explicit-any", "off"]]),
    ),
  },
);
