import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  {
    ignores: ["dist/**", "coverage/**", "node_modules/**", "docs/**"],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
      // The MCP stdio transport owns stdout: nothing in the server may write to it.
      "no-console": "error",
    },
  },
  {
    // CLI entrypoint legitimately prints to stdout (it is not the stdio server);
    // scripts and tests are developer tooling, not the server process.
    files: [
      "src/cli.ts",
      "tests/**/*.ts",
      "vitest.config.ts",
      "eslint.config.js",
    ],
    rules: {
      "no-console": "off",
    },
  },
  {
    // Developer tooling scripts (not the server process).
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node, console: "readonly" },
    },
    rules: {
      "no-console": "off",
    },
  },
);
