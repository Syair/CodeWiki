import { readFileSync } from "node:fs";
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Folder layering of src/lib (X20), lowest first. A folder imports only from
// rows above it; folders on one row are peers and may not import each other
// unless `peers: true`. A declaration two layers share moves down to the
// lower one; `reads` names the few higher files a row may still import, each
// one an import-free declaration it reads by design. Tests are exempt:
// integration tests reach upward to stage a scenario. A file placed directly
// in src/lib/wiki/, or in a folder no row names, sits in no zone, which
// `codewiki/unplaced-module` reports.
const LAYERS = [
  {
    peers: true,
    dirs: [
      "src/lib/util",
      "src/lib/fs",
      "src/lib/git.ts",
      "src/lib/git-internal.ts",
      "src/lib/git-object-name.ts",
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
  // The secret store reads each provider where its consumer declares it:
  // the two catalogs, which import nothing.
  { dirs: ["src/lib/credentials"], reads: ["src/lib/agents/catalog.ts", "src/lib/decisions/catalog.ts"] },
  { dirs: ["src/lib/agents", "src/lib/decisions"] },
  { dirs: ["src/lib/runs"] },
  { dirs: ["src/lib/wiki/page"] },
  { dirs: ["src/lib/wiki/store"] },
  // The Feature map takes the Reference shape and the id encoder from the Page
  // layer and its file path from the store. Neither reads it back: Map
  // evidence never reaches a Page or the Routing map.
  { dirs: ["src/lib/wiki/feature-map"] },
  { dirs: ["src/lib/wiki/placement"] },
  { dirs: ["src/lib/drift"] },
  { dirs: ["src/lib/wiki/code-graph", "src/lib/wiki/publication"] },
  // The Map integrator writes the Feature map. It is a flow beside
  // Publication and above it: it reads the caller's authority from there and
  // binds a link only to what Publication has put on disk.
  { dirs: ["src/lib/wiki/map-integrator"] },
  {
    dirs: [
      "src/lib/wiki/search",
      "src/lib/wiki/reader",
      "src/lib/wiki/coverage",
      "src/lib/wiki/freshness",
    ],
  },
  // Reads several members' wikis side by side; nothing below it
  // knows a second WikiTarget exists.
  { dirs: ["src/lib/wiki/workspace"] },
  { dirs: ["src/lib/wiki/relationship-discovery"] },
  { dirs: ["src/lib/evidence"] },
  // Workspace impact reads Workspace relationships, freshness change mapping and EvidencePack.
  { dirs: ["src/lib/wiki/workspace-impact"] },
  { dirs: ["src/lib/wiki/generation"] },
  { dirs: ["src/lib/wiki/refresh", "src/lib/wiki/categories"] },
  // Proposes a Feature map and adds a State chart to a Page a Feature names.
  // Below Planning on purpose: it cannot call Page Discovery, which refuses a
  // wiki with no Pages, and Planning reads its bindings.
  // Workspace Relationship Discovery proposes a separate artifact.
  { dirs: ["src/lib/wiki/map-generation"], excludes: ["src/lib/wiki/relationship-discovery"] },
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
const LAYER_MESSAGE =
  "src/lib layering (eslint.config.mjs LAYERS): import only from lower rows; move the shared declaration down instead.";
const layerZones = LAYERS.flatMap(({ dirs, peers, reads = [], excludes = [] }, i) =>
  dirs.flatMap((target) => {
    const forbidden = [
      ...LAYERS.slice(i + 1).flatMap((l) => l.dirs),
      ...(peers ? [] : dirs.filter((d) => d !== target)),
      ...excludes,
      ...ENTRY,
    ];
    // A dir holding a `reads` file gets a zone of its own, since an exception
    // is relative to the one `from` it carves out of.
    const exceptIn = (dir) =>
      reads.filter((file) => file.startsWith(`${dir}/`)).map((file) => `./${file.slice(dir.length + 1)}`);
    const carved = forbidden.filter((dir) => exceptIn(dir).length > 0);
    return [
      {
        target: `./${target}`,
        from: forbidden.filter((dir) => !carved.includes(dir)).map((d) => `./${d}`),
        message: LAYER_MESSAGE,
      },
      ...carved.map((dir) => ({
        target: `./${target}`,
        from: `./${dir}`,
        except: exceptIn(dir),
        message: LAYER_MESSAGE,
      })),
    ];
  }),
);

// A src/lib file no row or entry point names has no zone, so it could import
// anything and be imported from anywhere. Placing it is the decision.
const placedGlobs = [...LAYERS.flatMap(({ dirs }) => dirs), ...ENTRY]
  .filter((path) => path.startsWith("src/lib"))
  .map((path) => (/\.[cm]?[jt]sx?$/.test(path) ? path : `${path}/**`));

/**
 * Where each runner collects tests: the vitest projects' include globs
 * (vitest.config.ts) and Playwright's testDir. `scripts/agent-rules.test.ts`
 * holds this list to those configs.
 */
export const COLLECTED_TESTS = {
  vitest: ["src/**/*.test.ts", "scripts/**/*.test.ts", "bin/**/*.test.ts", "src/**/*.test.tsx"],
  playwright: ["e2e/**"],
};

/** Every slug and id of the checked-in wiki, which e2e uses as its fixture. */
function wikiPageKeys() {
  try {
    const index = JSON.parse(readFileSync(new URL("./.codewiki/index.json", import.meta.url), "utf8"));
    return new Set(index.pages.flatMap((page) => [page.slug, page.id.toUpperCase()]));
  } catch {
    return new Set();
  }
}

/** Reports the file itself: what is wrong is where it sits or what it is named. */
const reportFile = (message) => ({
  meta: { type: "problem", schema: [] },
  create: (context) => ({ Program: (node) => context.report({ node, message }) }),
});

const codewikiPlugin = {
  rules: {
    "unplaced-module": reportFile(
      "This src/lib module is in no LAYERS row or ENTRY (eslint.config.mjs), so no layering applies to it. Move it into the folder that owns it, or add its folder to LAYERS. No file sits directly in src/lib/wiki/.",
    ),
    "uncollected-test": reportFile(
      "No test runner collects this file (COLLECTED_TESTS in eslint.config.mjs). Name it *.test.ts (node) or *.test.tsx (jsdom) under src/, scripts/ or bin/, or put a Playwright spec in e2e/.",
    ),
    "no-wiki-page-literal": {
      meta: { type: "problem", schema: [] },
      create(context) {
        const keys = wikiPageKeys();
        // A Page id is a ULID, which the reader resolves in any case; a slug is exact.
        const key = (text) => (/^[0-9a-z]{26}$/i.test(text) ? text.toUpperCase() : text);
        const check = (node, value) => {
          if (typeof value !== "string") return;
          const named = keys.has(key(value)) ? value : value.match(/\/wiki\/([^/?#"'`\s]+)/)?.[1];
          if (named === undefined || !keys.has(key(named.replace(/^.*--/, "")))) return;
          context.report({
            node,
            message: `"${named}" names a Page of the checked-in wiki. e2e runs against .codewiki/ as its fixture, which is regenerated: address Pages by role and position, never by slug, id or title.`,
          });
        };
        return {
          Literal: (node) => check(node, node.value),
          TemplateElement: (node) => check(node, node.value.cooked),
        };
      },
    },
  },
};

/** Every script extension ESLint parses here, so no module slips past a rule by its suffix. */
const SOURCE_EXTENSIONS = "{js,jsx,mjs,cjs,ts,tsx,mts,cts}";
const LIB_SOURCES = `src/lib/**/*.${SOURCE_EXTENSIONS}`;

const REMOTE_FONT = {
  name: "next/font/google",
  message:
    "Fetches fonts at build time, which breaks offline and egress-restricted builds. Use next/font/local or the `geist` package.",
};
const LINK_LAYER_MESSAGE =
  "Import Link, useRouter and useWikiPathname from @/components/wiki/project-link: it keeps a /wiki URL inside the project the tab's URL names.";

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
    // Local benchmark output, never committed.
    "bench/local/**",
  ]),
  {
    // A remote font turns `next build` into a network-dependent step, and
    // CodeWiki gets built on developer machines with no guarantee of egress to
    // fonts.googleapis.com. Geist is vendored through the `geist` package
    // instead; keep it that way.
    rules: { "no-restricted-imports": ["error", { paths: [REMOTE_FONT] }] },
  },
  {
    // A reader URL gains its project in one place (project-link.tsx). A link
    // or a navigation made with Next's own primitives carries a `/wiki/...`
    // URL as written, which leaves the tab's project for the app's current
    // one. The rule replaces the one above for these files, so it repeats it.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.ts", "**/*.test.tsx", "src/components/wiki/project-link.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            REMOTE_FONT,
            { name: "next/link", message: LINK_LAYER_MESSAGE },
            {
              name: "next/navigation",
              importNames: ["useRouter", "usePathname"],
              message: LINK_LAYER_MESSAGE,
            },
          ],
        },
      ],
    },
  },
  {
    files: [LIB_SOURCES],
    ignores: ["**/*.test.ts", "**/*.test.tsx"],
    rules: { "import/no-restricted-paths": ["error", { zones: layerZones }] },
  },
  { plugins: { codewiki: codewikiPlugin } },
  {
    files: [LIB_SOURCES],
    ignores: ["**/*.test.ts", "**/*.test.tsx", ...placedGlobs],
    rules: { "codewiki/unplaced-module": "error" },
  },
  {
    files: ["**/*.{test,spec}.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    ignores: [...COLLECTED_TESTS.vitest, ...COLLECTED_TESTS.playwright],
    rules: { "codewiki/uncollected-test": "error" },
  },
  {
    files: [`e2e/**/*.${SOURCE_EXTENSIONS}`],
    rules: { "codewiki/no-wiki-page-literal": "error" },
  },
]);

export default eslintConfig;
