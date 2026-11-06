import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Folder layering of src/lib (X20), lowest first. A folder imports only from
// rows above it; folders on one row are peers and may not import each other
// unless `peers: true`. A declaration two layers share moves down to the
// lower one. Tests are exempt: integration tests reach upward to stage a
// scenario. A file placed directly in src/lib/wiki/ sits in no zone, so new
// modules go into the folder that owns them.
const LAYERS = [
  {
    peers: true,
    dirs: [
      "src/lib/util",
      "src/lib/fs",
      "src/lib/git.ts",
      "src/lib/git-internal.ts",
      "src/lib/outcome.ts",
      "src/lib/http",
      "src/lib/format.ts",
      "src/lib/theme.ts",
      "src/lib/utils.ts",
      "src/lib/repository-path.ts",
      "src/lib/projects",
    ],
  },
  { dirs: ["src/lib/code"] },
  { dirs: ["src/lib/source"] },
  // Peers: agents, credentials and decisions import each other today.
  { peers: true, dirs: ["src/lib/agents", "src/lib/credentials", "src/lib/decisions"] },
  { dirs: ["src/lib/runs"] },
  { dirs: ["src/lib/wiki/page"] },
  { dirs: ["src/lib/wiki/store"] },
  { dirs: ["src/lib/wiki/placement"] },
  { dirs: ["src/lib/drift"] },
  { dirs: ["src/lib/wiki/code-graph", "src/lib/wiki/publication"] },
  {
    dirs: [
      "src/lib/wiki/search",
      "src/lib/wiki/reader",
      "src/lib/wiki/coverage",
      "src/lib/wiki/freshness",
    ],
  },
  { dirs: ["src/lib/evidence"] },
  { dirs: ["src/lib/wiki/generation"] },
  { dirs: ["src/lib/wiki/refresh", "src/lib/wiki/categories"] },
  { dirs: ["src/lib/wiki/planning"] },
  { dirs: ["src/lib/wiki/consolidation"] },
  { dirs: ["src/lib/wiki/operations"] },
  { dirs: ["src/lib/wiki/ask"] },
];
/** Entry points: they may import any layer, and no layer may import them. */
const ENTRY = [
  "src/lib/mcp",
  "src/lib/bench",
  "src/cli",
  "src/app",
  "src/components",
  "scripts",
  "bench",
  "e2e",
];
const layerZones = LAYERS.flatMap(({ dirs, peers }, i) =>
  dirs.map((target) => ({
    target: `./${target}`,
    from: [
      ...LAYERS.slice(i + 1).flatMap((l) => l.dirs),
      ...(peers ? [] : dirs.filter((d) => d !== target)),
      ...ENTRY,
    ].map((d) => `./${d}`),
    message:
      "src/lib layering (eslint.config.mjs LAYERS): import only from lower rows; move the shared declaration down instead.",
  })),
);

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
  {
    files: ["src/lib/**/*.{ts,tsx,mjs}"],
    ignores: ["**/*.test.ts", "**/*.test.tsx"],
    rules: { "import/no-restricted-paths": ["error", { zones: layerZones }] },
  },
]);

export default eslintConfig;
