#!/usr/bin/env node
/**
 * How a headless caller pairs a source root with a wiki dir (COD-44/COD-104,
 * ADR-0020/0023): the rules of the **WikiTarget** agent adapter
 * (`resolveAgentWikiTarget`, src/lib/wiki/store/target.ts) and of the drift nudge
 * (bin/codewiki-drift-nudge.mjs), which must stay dependency-free (ADR-0028)
 * and so cannot load the adapter. One copy, because the nudge's own copy had
 * already lost a rule.
 *
 * By default `cwd = callCwd ?? target ?? processCwd` and the wiki dir is the
 * in-repo `<cwd>/.codewiki`. An out-of-repo wiki is configured by an absolute
 * `target` + `wikiDir` pair (CODEWIKI_TARGET + CODEWIKI_WIKI_DIR, or the
 * CLI's `--source`/`--wiki`). The pair is process-scoped: once configured, a
 * differing per-call `cwd` is refused instead of combining one project's
 * source root with another project's wiki.
 *
 * Pure: it reads no environment and touches no disk. Whether the wiki dir
 * exists is each caller's question.
 */

import { isAbsolute, join } from "node:path";
import { containsPath, samePath } from "./path-identity.mjs";
import { WIKI_DIR } from "./wiki-dir.mjs";

/**
 * @typedef {object} WikiTargetConfiguration
 * @property {string} [callCwd] A per-call source root (an MCP call's `cwd`, the nudge's argument).
 * @property {string} [target] The configured source root (CODEWIKI_TARGET).
 * @property {string} [wikiDir] The configured out-of-repo wiki dir (CODEWIKI_WIKI_DIR).
 * @property {string} processCwd The last resort for the source root.
 * @property {{ call?: string, target?: string, wikiDir?: string }} [names]
 *   What the messages call the three inputs, so a refusal names the flag or
 *   variable the caller actually used.
 */

/**
 * @typedef {{ ok: true, cwd: string, wikiDir: string, cwdSource: string, wikiDirSource: string }} WikiTargetPairing
 * @typedef {"empty" | "unpaired" | "relative" | "contains-source" | "call-mismatch"} WikiTargetRule
 * @typedef {{ ok: false, rule: WikiTargetRule, problem: string }} WikiTargetRefusal
 */

/**
 * @param {WikiTargetConfiguration} input
 * @returns {WikiTargetPairing | WikiTargetRefusal}
 */
export function pairWikiTarget(input) {
  const { callCwd, target, wikiDir, processCwd } = input;
  const callName = input.names?.call ?? "per-call cwd";
  const targetName = input.names?.target ?? "CODEWIKI_TARGET";
  const wikiName = input.names?.wikiDir ?? "CODEWIKI_WIKI_DIR";

  if (wikiDir === undefined) {
    const cwd = callCwd ?? target ?? processCwd;
    const cwdSource = callCwd ? "call cwd" : target !== undefined ? targetName : "process.cwd()";
    return { ok: true, cwd, wikiDir: join(cwd, WIKI_DIR), cwdSource, wikiDirSource: "in-repo default" };
  }

  /** @type {(rule: WikiTargetRule, problem: string) => WikiTargetRefusal} */
  const refuse = (rule, problem) => ({ ok: false, rule, problem });
  if (!wikiDir.trim()) return refuse("empty", `${wikiName} is empty.`);
  if (!target?.trim()) return refuse("unpaired", `${wikiName} must be paired with ${targetName}.`);
  if (!isAbsolute(target) || !isAbsolute(wikiDir)) {
    return refuse("relative", `${targetName} and ${wikiName} must both be absolute paths.`);
  }
  // The rule the registry applies to an outputPath (ADR-0023), for the same
  // reason and one more: CodeWiki writes and relocates the wiki dir as a
  // directory it owns, and a wiki dir holding the source root has no
  // deployment shape to derive, since its Pages would sit among the very
  // code they cite (ADR-0059).
  if (containsPath(wikiDir, target)) {
    return refuse(
      "contains-source",
      `${wikiName} ${wikiDir} is ${targetName} ${target} or contains it. ` +
        "Point it at a directory CodeWiki can own outright.",
    );
  }
  if (callCwd && !samePath(callCwd, target)) {
    return refuse(
      "call-mismatch",
      `${callName} ${callCwd} does not match ${targetName} ${target}; ` +
        `${wikiName} is bound to that source root.`,
    );
  }
  return { ok: true, cwd: target, wikiDir, cwdSource: targetName, wikiDirSource: wikiName };
}
