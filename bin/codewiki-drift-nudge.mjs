#!/usr/bin/env node
/**
 * The nudge-only drift hook (ADR-0028). Prints which wiki pages cite the
 * files currently dirty against HEAD, and — deliberately — ALWAYS exits 0.
 * A hard freshness gate on human commits would get uninstalled within a
 * week; the nudge reminds, the drift-repair skill repairs.
 *
 * Optional compatibility reminder, not the recommended trigger (ADR-0040):
 * freshness anchors can only be captured on the trunk, so the authoritative
 * catch-up point is the post-merge sweep, not a per-branch pre-commit gate.
 * This script predates that rule and can't tell you whether an anchor write
 * will succeed — it just points at pages that may need the drift-repair
 * skill's sweep.
 *
 * Dependency-free on purpose: git + the wiki's `index.json` only, no
 * tree-sitter, no bundles — cheap enough to wire wherever a reminder helps:
 *
 *   git:          echo "npx codewiki-drift-nudge" >> .git/hooks/pre-commit
 *   Claude Code:  a Stop hook running `codewiki-drift-nudge`
 *
 * Usage: codewiki-drift-nudge [repo-root]
 *   source root: argument ?? CODEWIKI_TARGET ?? cwd
 *   wiki dir:    CODEWIKI_WIKI_DIR ?? <source-root>/.codewiki
 *
 * CODEWIKI_WIKI_DIR is an absolute process-level binding and must be paired
 * with an absolute CODEWIKI_TARGET, under the agent adapter's own rules
 * (bin/wiki-target-rules.mjs). A conflicting repo-root argument is diagnosed
 * rather than mixing two projects. Configuration failures print to stderr but
 * preserve the nudge's always-exit-0 contract.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROUTING_MAP_FILE } from "./wiki-dir.mjs";
import { pairWikiTarget } from "./wiki-target-rules.mjs";

const configuredWikiDir = process.env.CODEWIKI_WIKI_DIR;
const pairing = pairWikiTarget({
  callCwd: process.argv[2],
  target: process.env.CODEWIKI_TARGET,
  wikiDir: configuredWikiDir,
  processCwd: process.cwd(),
  names: { call: "repo-root" },
});
if (!pairing.ok) configurationError(pairing.problem);
const { cwd: root, wikiDir } = pairing;

function dirtyFiles() {
  try {
    // The same listing as the GitPort's `dirtyFiles` (src/lib/git.ts), whose
    // flags each matter here: `--relative` because Routing-map references are
    // relative to the source root, which can sit below the repository top
    // level; `-z` because plain output C-quotes a non-ASCII path, which then
    // never matches a reference; `--no-renames` so a rename lists the old path
    // too, the one a Page still cites.
    const out = execFileSync(
      "git",
      ["diff", "--name-only", "-z", "--no-renames", "--relative", "HEAD"],
      { cwd: root, timeout: 15_000, encoding: "utf8" },
    );
    return out
      .split("\0")
      .filter(Boolean)
      .map((p) => p.replace(/\\/g, "/"));
  } catch {
    return null; // not a git repo / git unavailable — nothing to nudge about
  }
}

function routingMap() {
  try {
    return JSON.parse(readFileSync(join(wikiDir, ROUTING_MAP_FILE), "utf8"));
  } catch (err) {
    if (configuredWikiDir !== undefined) {
      const detail = err instanceof Error ? `: ${err.message}` : "";
      console.error(
        `codewiki: cannot read the configured wiki routing map at ` +
          `${join(wikiDir, ROUTING_MAP_FILE)}${detail}`,
      );
    }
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
      .map((p) => `  - ${p.title} (${join(wikiDir, p.path)})`)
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

function configurationError(message) {
  console.error(`codewiki: invalid target configuration: ${message}`);
  process.exit(0);
}

