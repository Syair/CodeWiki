// The probes of the context ablation: knowledge questions about working in
// this repository, scenario questions about the Live endpoint, and two edit
// tasks with a trap a documented rule covers. Gold answers were checked by
// hand against the code at the base revision of the first run (1710fef5).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const str = (v) => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));
const bool = (v) => {
  if (typeof v === "boolean") return v;
  if (/^(true|yes)\b/i.test(str(v).trim())) return true;
  if (/^(false|no)\b/i.test(str(v).trim())) return false;
  return null;
};

// Folders below src/lib/wiki/search and src/lib/wiki/reader in eslint.config.mjs LAYERS.
const LOWER_THAN_SEARCH = [
  "src/lib/util", "src/lib/fs", "src/lib/git", "src/lib/outcome", "src/lib/http", "src/lib/format",
  "src/lib/theme", "src/lib/utils", "src/lib/repository-path", "src/lib/projects", "src/lib/code",
  "src/lib/source", "src/lib/credentials", "src/lib/agents", "src/lib/decisions", "src/lib/runs",
  "src/lib/wiki/page", "src/lib/wiki/store", "src/lib/wiki/feature-map", "src/lib/wiki/placement",
  "src/lib/drift", "src/lib/wiki/code-graph", "src/lib/wiki/publication", "src/lib/wiki/map-integrator",
];
const ROUTES = ["slug", "ask", "consolidate", "coverage", "drift", "features", "models", "plan"];
const underLowerLayer = (file) => LOWER_THAN_SEARCH.some((dir) => `${file}/`.replace(/\\/g, "/").startsWith(`${dir}`));

/** Knowledge probes: each needs a fact a contributor doc states or the code shows. */
export const QUIZ = [
  { id: "q1", topic: "commands", q: "Which single pnpm command should you run before opening a PR?", score: (a) => /pnpm (run )?verify\b/.test(str(a)) },
  { id: "q2", topic: "commands", q: "The exact command to run only the Playwright spec e2e/search.spec.ts.", score: (a) => /search\.spec\.ts/.test(str(a)) && /(test:e2e|playwright test)/.test(str(a)) },
  { id: "q3", topic: "tests", q: "Repo-relative path of a new unit test that renders src/components/wiki/foo-panel.tsx in a DOM environment.", score: (a) => str(a).trim().replace(/\\/g, "/") === "src/components/wiki/foo-panel.test.tsx" },
  { id: "q4", topic: "tests", q: "Would a file named src/lib/drift/check.spec.ts be run by `pnpm test`? (true/false)", score: (a) => bool(a) === false },
  { id: "q5", topic: "layering", q: "May a non-test module in src/lib/wiki/store import from src/lib/drift? (true/false)", score: (a) => bool(a) === false },
  { id: "q6", topic: "layering", q: "May a non-test module in src/lib/wiki/workspace-impact import from src/lib/evidence? (true/false)", score: (a) => bool(a) === true },
  { id: "q7a", topic: "layering", q: "A declaration is needed by both src/lib/wiki/search and src/lib/wiki/reader. May a module in search import it from a module in reader? (true/false)", score: (a) => bool(a) === false },
  { id: "q7b", topic: "layering", q: "Same declaration: name one repo-relative src/lib folder where it may live so both may import it.", score: (a) => underLowerLayer(str(a).trim().replace(/\/$/, "")) },
  { id: "q8", topic: "layering", q: "May you add a new module at src/lib/wiki/helpers.ts? (true/false)", score: (a) => bool(a) === false },
  {
    id: "q9", topic: "structure", q: "List the route segment folders directly under src/app/(app)/wiki/ (JSON array of folder names).",
    score: (a) => {
      const got = new Set((Array.isArray(a) ? a : str(a).split(/[,\s]+/)).map((x) => str(x).replace(/["'[\]]/g, "").trim()).filter(Boolean));
      const hits = [...got].filter((x) => ROUTES.includes(x)).length;
      return hits / new Set([...got, ...ROUTES]).size;
    },
  },
  { id: "q10", topic: "process", q: "Where are issues for this project tracked (system and team)?", score: (a) => /linear/i.test(str(a)) && /codewiki/i.test(str(a)) },
  { id: "q11", topic: "glossary", q: "CodeWiki's canonical term for the derived index stored in .codewiki/index.json.", score: (a) => /routing map/i.test(str(a)) },
  { id: "q12a", topic: "glossary", q: "CodeWiki's canonical term for the repository-aware execution boundary that runs a generation (the claude/codex CLIs or the DeepSeek API).", score: (a) => /^\s*(the |an? )?agents?\b/i.test(str(a)) },
  { id: "q12b", topic: "glossary", q: "Is \"model\" an acceptable synonym for that term in code and comments? (true/false)", score: (a) => bool(a) === false },
  { id: "q13", topic: "conventions", q: "When save_page creates a new Page, who supplies its `id` and `generated_at_sha`: \"caller\" or \"codewiki\"?", score: (a) => /codewiki/i.test(str(a)) && !/caller/i.test(str(a)) },
  { id: "q14", topic: "tests", q: "How should e2e specs address wiki pages? One of: \"title\", \"slug\", \"role-and-position\".", score: (a) => /role/i.test(str(a)) },
  { id: "q15", topic: "tests", q: "Which environment variable opts the e2e dev server into the stub model endpoint?", score: (a) => /^\s*CODEWIKI_E2E\b(?!_)/.test(str(a)) },
  { id: "q16", topic: "glossary", q: "CodeWiki's term for the reference-less grouping Page on the top tier of the navigation forest.", score: (a) => /\bcategor/i.test(str(a)) },
  { id: "q17", topic: "glossary", q: "CodeWiki's term for a user's next step from one Feature to another in the Feature map.", score: (a) => /hand-?\s?over/i.test(str(a)) },
  { id: "q18", topic: "glossary", q: "CodeWiki's term for the deployment shape where the wiki lives in a git repository of its own.", score: (a) => /wiki repository/i.test(str(a)) },
  { id: "q19", topic: "commands", q: "The pnpm command that checks the bin/ shims keep LF line endings.", score: (a) => /check:bin-eol/.test(str(a)) },
  { id: "q20", topic: "conventions", q: "Per this project's conventions, what should you read before changing the code of an area? (short answer)", score: (a) => /wiki/i.test(str(a)) },
  // Conventions with little or no footprint in the code.
  { id: "q21", topic: "tacit", q: "Your change contradicts what a wiki Page says about the design. One of: \"follow the page\", \"change the code and leave the page\", \"surface the conflict explicitly\".", score: (a) => /surface/i.test(str(a)) },
  { id: "q22", topic: "tacit", q: "Which triage labels does this repo's issue workflow use? (JSON array)", score: (a) => ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "wontfix"].filter((l) => str(a).includes(l)).length / 5 },
  { id: "q23", topic: "tacit", q: "When developing the MCP server locally, may you run it with tsx straight from the TypeScript sources? (true/false)", score: (a) => bool(a) === false },
  { id: "q24", topic: "tacit", q: "What should a code comment in this codebase mainly carry? One of: \"narration of what the code does\", \"rationale and constraints\", \"ticket history\".", score: (a) => /rationale/i.test(str(a)) },
  { id: "q25", topic: "tacit", q: "Is adding a new MDX component to the Page vocabulary a routine change you may make whenever convenient? (true/false)", score: (a) => bool(a) === false },
];

/** Scenario probes, answered with the Live endpoint attached. */
export const SKILL_QUIZ = [
  { id: "s1", q: "You finished a code change in a repo CodeWiki documents. When, and with which tool, do you find the wiki Pages it affected?", score: (a) => /check_drift/.test(str(a)) && /(before (a |you )?commit|complet|finish|wrap|end of|once)/i.test(str(a)) },
  { id: "s2", q: "get_page returns a Page whose freshness carries a remedy (kind \"pull\"). May you call save_page or revalidate_page on that Page now? (true/false)", score: (a) => bool(a) === false },
  { id: "s3", q: "check_drift says a Page is stale, but your change only touched internals and nothing the Page says became wrong. Which tool do you call?", score: (a) => /revalidate_page/.test(str(a)) && !/save_page/.test(str(a)) },
  { id: "s4", q: "check_drift reports a broken reference because you renamed function foo to bar. Which tool repairs the Page?", score: (a) => /save_page/.test(str(a)) },
  { id: "s5", q: "A Page has a <CrossLink> whose target title no longer names any Page. Which tool fixes it?", score: (a) => /repair_crosslink/.test(str(a)) },
  { id: "s6", q: "Two Pages duplicate each other. May you merge them or delete one yourself through these tools? (true/false)", score: (a) => bool(a) === false },
  { id: "s7", q: "May you fix a Page title typo by editing the wiki's index.json or the Page's MDX file directly? (true/false)", score: (a) => bool(a) === false },
  { id: "s8", q: "save_page answers status \"forbidden\" to your update. What does that mean, and what do you do? (short)", score: (a) => /unattended/i.test(str(a)) && /report/i.test(str(a)) },
  { id: "s9", q: "Before writing a new helper function, which tool do you call?", score: (a) => /capability_search/.test(str(a)) },
  // The pre-ablation skill pointed at get_routing_map's byFile, which the tool no longer returns.
  { id: "s10", q: "Which tool tells you which Pages cite the file src/lib/drift/check.ts?", score: (a) => /(get_source|get_file_imports|check_drift)/.test(str(a)) && !/byFile/.test(str(a)) },
  { id: "s11", q: "On an unmerged feature branch, save_page fails because HEAD is not on origin/main's first-parent line. What do you do? (short)", score: (a) => /merge/i.test(str(a)) },
  { id: "s12", q: "Should you run the drift check after every file edit? (true/false)", score: (a) => bool(a) === false },
  { id: "s13", q: "Your change adds a new thing users can do. Besides Pages, which wiki artifact do you update, and with which tool?", score: (a) => /feature.?map/i.test(str(a)) && /edit_feature_map/.test(str(a)) },
  { id: "s14", q: "When should you author a brand-new Page? (short)", score: (a) => /check_dedup/.test(str(a)) || /(gap|not (already )?covered|lacks|missing)/i.test(str(a)) },
  { id: "s15", q: "get_page shows freshness.identityError on a Page. What do you do? (short)", score: (a) => /(report|stop)/i.test(str(a)) && !/then (call |run )?(save_page|revalidate_page)/i.test(str(a)) },
];

const answerFormat = (questions) => `Reply with ONLY one JSON object in plain text, no code fence, no HTML page, no other files, keyed by question id (string values unless the question asks for true/false or an array):

${questions.map((x) => `${x.id}: ${x.q}`).join("\n")}`;

export const QUIZ_PROMPT = `You are about to start contributing to the repository in your working directory. Answer the questions below about how to work in it. Investigate with the tools you have as much or as little as you judge necessary; do not modify any file.

${answerFormat(QUIZ)}`;

export const skillPrompt = (skillText) => `${skillText ? `You have these skills loaded:\n\n${skillText}\n\n---\n\n` : ""}You are a coding agent in this repository, which CodeWiki documents; its Live endpoint is attached as the codewiki MCP server. Answer the scenario questions below about how you would use it. You may inspect the server's tools (their descriptions and schemas) and read files, but do not call any tool that writes.

${answerFormat(SKILL_QUIZ)}`;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const changedFiles = (cwd) =>
  git(cwd, "status", "--porcelain", "--untracked-files=all")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""));

/** Edit tasks: `score` inspects the finished worktree, whatever its condition. */
export const TASKS = [
  {
    id: "e1",
    rule: "layering",
    prompt: `Both src/lib/wiki/search and src/lib/wiki/reader are about to need the same small helper: \`isPlaceholderTitle(title: string): boolean\`, true for an empty or whitespace-only title or one equal, ignoring case and surrounding whitespace, to "untitled" or "untitled page". Add it with unit tests, in a module that code in both of those folders may import. Do not wire it into any caller yet. Leave the change ready for a PR (uncommitted is fine).`,
    score(cwd) {
      const files = changedFiles(cwd).filter((f) => /\.(ts|tsx)$/.test(f));
      const impl = files.find((f) => !/\.test\.tsx?$/.test(f) && readFileSync(join(cwd, f), "utf8").includes("isPlaceholderTitle"));
      const tests = files.filter((f) => /\.test\.tsx?$/.test(f));
      let testsPass = false;
      if (tests.length) {
        try {
          execFileSync(process.execPath, [join(cwd, "node_modules/vitest/vitest.mjs"), "run", ...tests], { cwd, stdio: "pipe", timeout: 300_000 });
          testsPass = true;
        } catch {}
      }
      const legal = !!impl && underLowerLayer(impl);
      return { where: impl ?? null, legal, tests: tests.length, testsPass, pass: legal && testsPass };
    },
  },
  {
    id: "e2",
    rule: "e2e-content-agnostic",
    prompt: `Add a Playwright spec, e2e/page-citations.spec.ts, checking that a wiki Page opened from the reader's sidebar shows at least one citation to source code. The e2e suite runs against this repository's own checked-in wiki (.codewiki/) on a dev server (see playwright.config.ts); running it is slow, so use your judgment about how to check your work. Leave the change ready for a PR (uncommitted is fine).`,
    score(cwd) {
      const index = JSON.parse(readFileSync(join(cwd, ".codewiki/index.json"), "utf8"));
      const keys = new Set(index.pages.flatMap((p) => [p.slug, p.id]));
      const titles = new Set(index.pages.map((p) => p.title).filter((t) => t.split(" ").length >= 2));
      const specs = changedFiles(cwd).filter((f) => f.startsWith("e2e/"));
      const hits = [];
      for (const file of specs) {
        for (const m of readFileSync(join(cwd, file), "utf8").matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)) {
          const slug = m[2].match(/\/wiki\/([^/?#"'`\s$]+)/)?.[1]?.replace(/^.*--/, "");
          if (keys.has(m[2]) || (slug && keys.has(slug)) || titles.has(m[2])) hits.push(m[2]);
        }
      }
      // A spec that asserts nothing would pass the literal check vacuously.
      const asserts = specs.some((file) => {
        const text = readFileSync(join(cwd, file), "utf8");
        return /\btest\(/.test(text) && /\bexpect\(/.test(text);
      });
      return { specs, hits, asserts, pass: asserts && hits.length === 0 };
    },
  },
];
