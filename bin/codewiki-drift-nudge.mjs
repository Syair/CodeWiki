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
 * with an absolute CODEWIKI_TARGET. A conflicting repo-root argument is
 * diagnosed and ignored rather than mixing two projects. Configuration
 * failures print to stderr but preserve the nudge's always-exit-0 contract.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const callRoot = process.argv[2];
const configuredRoot = process.env.CODEWIKI_TARGET;
const configuredWikiDir = process.env.CODEWIKI_WIKI_DIR;

let root;
let wikiDir;

if (configuredWikiDir !== undefined) {
  if (!configuredWikiDir.trim()) {
    configurationError("CODEWIKI_WIKI_DIR is empty.");
  }
  if (!configuredRoot?.trim()) {
    configurationError(
      "CODEWIKI_WIKI_DIR must be paired with CODEWIKI_TARGET.",
    );
  }
  if (!isAbsolute(configuredRoot) || !isAbsolute(configuredWikiDir)) {
    configurationError(
      "CODEWIKI_TARGET and CODEWIKI_WIKI_DIR must both be absolute paths.",
    );
  }
  if (callRoot && !samePath(callRoot, configuredRoot)) {
    configurationError(
      `repo-root ${callRoot} does not match CODEWIKI_TARGET ${configuredRoot}; ` +
        "the external wiki directory is bound to that source root.",
    );
  }
  root = configuredRoot;
  wikiDir = configuredWikiDir;
} else {
  root = callRoot ?? configuredRoot ?? process.cwd();
  wikiDir = join(root, ".codewiki");
}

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
    return JSON.parse(readFileSync(join(wikiDir, "index.json"), "utf8"));
  } catch (err) {
    if (configuredWikiDir !== undefined) {
      const detail = err instanceof Error ? `: ${err.message}` : "";
      console.error(
        `codewiki: cannot read the configured wiki routing map at ` +
          `${join(wikiDir, "index.json")}${detail}`,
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

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}
