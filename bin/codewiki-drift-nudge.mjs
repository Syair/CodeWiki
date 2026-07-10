#!/usr/bin/env node
/**
 * The nudge-only drift hook (ADR-0028). Prints which wiki pages cite the
 * files currently dirty against HEAD, and — deliberately — ALWAYS exits 0.
 * A hard freshness gate on human commits would get uninstalled within a
 * week; the nudge reminds, the drift-repair skill repairs.
 *
 * Dependency-free on purpose: git + `.codewiki/index.json` only, no
 * tree-sitter, no bundles — cheap enough for a pre-commit or session-stop
 * hook. Wire it wherever a reminder helps:
 *
 *   git:          echo "npx codewiki-drift-nudge" >> .git/hooks/pre-commit
 *   Claude Code:  a Stop hook running `codewiki-drift-nudge`
 *
 * Usage: codewiki-drift-nudge [repo-root]   (defaults to cwd)
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? process.cwd();

function dirtyFiles() {
  try {
    const out = execFileSync("git", ["diff", "--name-only", "HEAD"], {
      cwd: root,
      timeout: 15_000,
      encoding: "utf8",
    });
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((p) => p.replace(/\\/g, "/"));
  } catch {
    return null; // not a git repo / git unavailable — nothing to nudge about
  }
}

function routingMap() {
  try {
    return JSON.parse(readFileSync(join(root, ".codewiki", "index.json"), "utf8"));
  } catch {
    return null; // no wiki here — nothing to nudge about
  }
}

const dirty = dirtyFiles();
const map = routingMap();
if (dirty && dirty.length && map && Array.isArray(map.pages)) {
  const dirtySet = new Set(dirty);
  const affected = map.pages.filter(
    (p) =>
      Array.isArray(p.references) &&
      p.references.some((path) => dirtySet.has(path)),
  );
  if (affected.length) {
    const list = affected
      .slice(0, 8)
      .map((p) => `  - ${p.title} (.codewiki/${p.path})`)
      .join("\n");
    const more = affected.length > 8 ? `\n  …and ${affected.length - 8} more` : "";
    console.log(
      `codewiki: ${affected.length} wiki page(s) cite files you changed:\n${list}${more}\n` +
        `codewiki: run the codewiki-drift-repair skill (check_drift → save_page) before this knowledge decays.`,
    );
  }
}

// Nudge-only, by design (ADR-0028): never block the commit/hook pipeline.
process.exit(0);
