import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * CONTEXT.md's `_Avoid_` lines, as a check instead of a reading assignment.
 *
 * Agents rarely read the 130 KB glossary before writing, and the vocabulary
 * slips it exists to prevent were caught by reviewers after the fact. So the
 * distinctive phrases are taken from those lines as written — the glossary
 * stays the one source — and counted in the code and the agent-facing docs.
 * A count may fall but never rise past BASELINE.
 *
 * Only multi-word phrases with no qualifier are checked. A one-word item
 * ("entry", "section") is ordinary English, and an item with a parenthesis or
 * an emphasised qualifier ("(alone)", "*as a name for…*") is avoided only in
 * one sense, which no pattern can tell apart. Those stay prose.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");

/** Uses that predate the check, or that mean something else. */
const BASELINE: Record<string, { count: number; why: string }> = {
  "api call": { count: 34, why: "an HTTP call between Workspace members, not a Handoff" },
  "merge-base": { count: 23, why: "git's merge-base in the PR and sweep CLI, not the Run anchor" },
  "file list": { count: 6, why: "predates the check" },
  "project path": { count: 5, why: "a filesystem path, not a Project id" },
  "out of date": { count: 4, why: "predates the check" },
  "invalid page": { count: 3, why: "predates the check" },
  "commits behind": { count: 3, why: "predates the check" },
  "external wiki": { count: 2, why: "predates the check" },
  "blast radius": { count: 2, why: "predates the check" },
  "wiki tree": { count: 1, why: "predates the check" },
  "stale checkout": { count: 1, why: "predates the check" },
  "project name": { count: 1, why: "a registry display name, not a Project id" },
};

function avoidedPhrases(glossary: string): Map<string, string> {
  const canonical = new Set(
    [...glossary.matchAll(/^\*\*([^*]+)\*\*/gm)].map((m) => m[1].replace(/\s*\(.*$/, "").toLowerCase()),
  );
  const phrases = new Map<string, string>();
  for (const [, line] of glossary.matchAll(/^_Avoid_:\s*(.+)$/gm)) {
    for (const raw of line.replace(/\([^)]*\)/g, "§").split(/[,;]/)) {
      if (raw.includes("§") || raw.includes("*")) continue;
      const item = raw.replace(/["“”]/g, "").trim();
      if (!/[\s-]/.test(item) || canonical.has(item.toLowerCase())) continue;
      // The canonical term is the bold one opening the entry above the line.
      const entry = glossary.slice(0, glossary.indexOf(line)).match(/^\*\*([^*]+)\*\*[^\n]*:\s*$/gm)?.at(-1) ?? "";
      phrases.set(item.toLowerCase(), entry.replace(/^\*\*([^*]+)\*\*.*$/, "$1"));
    }
  }
  return phrases;
}

const phrasePattern = (phrase: string) =>
  new RegExp(
    `(?<![\\w-])${phrase
      .split(/[\s-]+/)
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\s-]+")}(?![\\w-])`,
    "gi",
  );

describe("CONTEXT.md avoided phrases", () => {
  const phrases = avoidedPhrases(read("CONTEXT.md"));
  const files = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard", "src", "skills", "AGENTS.md"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => /\.(tsx?|md)$/.test(file) && !/\.test\.tsx?$/.test(file) && fs.existsSync(path.join(repoRoot, file)));
  const texts = files.map((file) => [file, read(file)] as const);

  it("reads the phrases off the glossary", () => {
    expect(phrases.size).toBeGreaterThan(40);
    expect(phrases.get("blast radius")).toBe("Impact plan");
  });

  it("matches a phrase across case, spaces and hyphens, and only as whole words", () => {
    expect("A blast-radius check, the Blast  radius".match(phrasePattern("blast radius"))).toHaveLength(2);
    expect("blast radiuses".match(phrasePattern("blast radius"))).toBeNull();
  });

  it("never uses one more often than its baseline", () => {
    const over = [...phrases].flatMap(([phrase, term]) => {
      const where = texts.flatMap(([file, text]) =>
        (text.match(phrasePattern(phrase)) ?? []).length ? [file] : [],
      );
      const count = texts.reduce((n, [, text]) => n + (text.match(phrasePattern(phrase)) ?? []).length, 0);
      const allowed = BASELINE[phrase]?.count ?? 0;
      return count > allowed ? [`"${phrase}" ×${count} (baseline ${allowed}) in ${where.join(", ")}: CONTEXT.md says ${term}`] : [];
    });
    expect(over).toEqual([]);
  });

  it("keeps no baseline for a phrase the glossary no longer avoids", () => {
    expect(Object.keys(BASELINE).filter((phrase) => !phrases.has(phrase))).toEqual([]);
  });
});
