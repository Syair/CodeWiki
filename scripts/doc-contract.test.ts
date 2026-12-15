import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_IMPACT_HINT_TOOL_NAMES, MCP_TOOL_NAMES } from "../src/lib/mcp/tool-names";
import { RESERVED_COMMAND_NAMES } from "../bin/command-names.mjs";

/**
 * The prose agents load (AGENTS.md, CONTEXT.md, the shipped skills, the
 * module READMEs) names commands, files, tools and env vars that the code can
 * rename under it. An agent that follows a stale name wastes a turn at best
 * and acts on a removed surface at worst, and no reviewer re-reads 200 KB of
 * prose per change. So every such name is checked against its source of
 * truth here, and a rename fails the build instead of the next agent.
 *
 * VISION.md and bench/DECISIONS.md are left out on purpose: they record intent
 * and decisions at a point in time, and their names are history.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");
// Tracked and new files, by their exact case: an existsSync() would accept a
// mis-cased path on Windows that Ubuntu CI then rejects. A file deleted in the
// working tree is gone for an agent too.
const tracked = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd: repoRoot, encoding: "utf8" })
  .split("\0")
  .filter((file) => file && fs.existsSync(path.join(repoRoot, file)));
const trackedSet = new Set(tracked);
const trackedDirs = new Set(
  tracked.flatMap((file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))),
);

const DOCS = tracked.filter(
  (file) =>
    ["AGENTS.md", "CLAUDE.md", "CONTEXT.md", "README.md", "bench/README.md", "bench/ANNOTATING.md"].includes(file) ||
    /^skills\/[^/]+\/SKILL\.md$/.test(file) ||
    /^bench\/[^/]+\/README\.md$/.test(file) ||
    /^src\/.*README\.md$/.test(file),
);

const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");

/** Text an agent would copy: inline code spans and fenced blocks. */
function codeOf(markdown: string): string[] {
  const fence = /^```[^\n]*\n([\s\S]*?)^```/gm;
  const fenced = [...markdown.matchAll(fence)].map((m) => m[1]);
  const inline = [...markdown.replace(fence, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  return [...fenced, ...inline];
}

const scripts = Object.keys(JSON.parse(read("package.json")).scripts as Record<string, string>);
// pnpm's own commands, which need no script.
const PNPM_BUILTINS = ["install", "add", "remove", "exec", "dlx", "why", "store", "update", "outdated", "list", "ls", "i", "link"];
const TOOL_VERBS = /^(get|save|check|edit|search|find|repair|revalidate|capability|list|delete|create|update)_[a-z_]+$/;
const TOP_DIRS = "(?:src|scripts|bin|e2e|bench|skills|public|\\.github|\\.codewiki)";
// Names that are deliberately not paths of this checkout.
const NOT_HERE: Record<string, string> = {
  "src/auth": "CONTEXT.md's example dialogue is about a user's repository",
  "src/orders.ts": "the Workspace impact request example names a member's file",
  "bench/experiments/cod-210/gold.json": "cited as history, in git at f13988f",
};
const codeText = tracked
  // This file plants stale names of its own, so it is no evidence of a read.
  .filter(
    (file) =>
      /\.(ts|tsx|mjs|js|cjs|ya?ml)$/.test(file) && !file.startsWith(".codewiki/") && file !== "scripts/doc-contract.test.ts",
  )
  .map(read)
  .join("\n");

/** An output location the docs describe is gitignored rather than tracked. */
function isIgnored(name: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "-q", "--no-index", `${name}/x`], { cwd: repoRoot });
    return true;
  } catch {
    return false;
  }
}

/** A markdown link's closing parenthesis is not part of the path. */
const unwrap = (name: string) =>
  name.endsWith(")") && name.split("(").length < name.split(")").length ? name.slice(0, -1) : name;

type Check = { name: string; pick: (markdown: string) => string[]; valid: (name: string) => boolean; planted: string };

const CHECKS: Check[] = [
  {
    name: "every `pnpm <x>` is a package.json script or a pnpm command",
    pick: (md) =>
      codeOf(md).flatMap((code) => [...code.matchAll(/(?:^|[\s;&|(])pnpm (?:run )?([a-z][\w:-]*)/g)].map((m) => m[1])),
    valid: (name) => scripts.includes(name) || PNPM_BUILTINS.includes(name),
    planted: "Run `pnpm test:unit` first.",
  },
  {
    name: "every `codewiki <command>` is a reserved command name",
    pick: (md) =>
      codeOf(md).flatMap((code) =>
        [...code.matchAll(/(?:^|[\s;&|(])codewiki ([a-z][a-z-]*)\b(?![./])/g)].map((m) => m[1]),
      ),
    valid: (name) => (RESERVED_COMMAND_NAMES as readonly string[]).includes(name),
    planted: "Then `codewiki rebuild --json`.",
  },
  {
    name: "every Live endpoint tool named is one the server registers",
    pick: (md) =>
      codeOf(md)
        .flatMap((code) => [...code.matchAll(/(?:mcp__codewiki__)?\b([a-z]+(?:_[a-z]+)+)\b/g)].map((m) => m[1]))
        .filter((name) => TOOL_VERBS.test(name)),
    valid: (name) => [...MCP_TOOL_NAMES, ...MCP_IMPACT_HINT_TOOL_NAMES].some(tool => tool === name),
    planted: "Call `get_page_by_file` with the path.",
  },
  {
    name: "every repository path named exists",
    pick: (md) =>
      [...md.matchAll(new RegExp(`(?<![\\w./<-])${TOP_DIRS}/[\\w./()\\[\\]@-]*[\\w)\\]/]`, "g"))]
        .map((m) => unwrap(m[0].replace(/[.:]+$/, "")).replace(/\/$/, ""))
        // Placeholders and globs name a family of files, not one.
        .filter((name) => !/[*<>{}$…]|\.\.\./.test(name)),
    valid: (name) => trackedSet.has(name) || trackedDirs.has(name) || name in NOT_HERE || isIgnored(name),
    planted: "The layers live in src/lib/wiki/layers.ts.",
  },
  {
    name: "every CODEWIKI_* env var named is read somewhere in code",
    pick: (md) => [...md.matchAll(/\bCODEWIKI_[A-Z0-9_]*[A-Z0-9]\b/g)].map((m) => m[0]),
    // The whole name: CODEWIKI_MCP_READ must not pass as a prefix of CODEWIKI_MCP_READONLY.
    valid: (name) => new RegExp(`\\b${name}\\b`).test(codeText),
    planted: "Set `CODEWIKI_MCP_READ` to lock it.",
  },
];

describe("names in agent-facing docs", () => {
  it("covers the docs agents load", () => {
    expect(DOCS).toEqual(expect.arrayContaining(["AGENTS.md", "CONTEXT.md", "skills/codewiki-wiki/SKILL.md"]));
  });

  for (const check of CHECKS) {
    it(check.name, () => {
      const stale = DOCS.flatMap((doc) =>
        check
          .pick(read(doc))
          .filter((name) => !check.valid(name))
          .map((name) => ({ doc, name })),
      );
      expect(stale).toEqual([]);
    });

    it(`${check.name}: flags a stale one`, () => {
      expect(check.pick(check.planted).filter((name) => !check.valid(name))).toHaveLength(1);
    });
  }
});
