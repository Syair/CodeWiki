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
    // Benchmark bundles (scripts/build-bench.mjs) — generated code.
    ".bench/**",
    // Playwright and pnpm scratch output: generated reports, screenshots, and
    // a vendored store, none of it source.
    "test-results/**",
    "playwright-report/**",
    "screenshots/**",
    ".pnpm-store/**",
    ".playwright-cli/**",
    // Claude Code keeps complete nested git worktrees here. Linting them
    // repeats the repository several times and reports stale branch failures.
    ".claude/**",
  ]),
  {
    // A remote font turns `next build` into a network-dependent step, and
    // CodeWiki gets built on developer machines with no guarantee of egress to
    // fonts.googleapis.com. Geist is vendored through the `geist` package
    // instead; keep it that way.
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "next/font/google",
              message:
                "Fetches fonts at build time, which breaks offline and egress-restricted builds. Use next/font/local or the `geist` package.",
            },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
