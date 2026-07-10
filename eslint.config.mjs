import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Assembled npm bundle (scripts/prepare-standalone.mjs) — generated code.
    "dist/**",
    // Claude Code keeps complete nested git worktrees here. Linting them
    // repeats the repository several times and reports stale branch failures.
    ".claude/**",
  ]),
]);

export default eslintConfig;
