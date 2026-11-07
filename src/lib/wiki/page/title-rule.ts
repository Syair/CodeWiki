/**
 * Topic-noun title rule (ADR-0022, COD-35).
 *
 * A wiki page title must name its *subject* — a noun phrase — not describe a
 * process. "Page generation", not "Page generation flow"; "Boot sequence", not
 * "How npx codewiki boots". `type` carries the content style (a flow page can be
 * a narrative); the title must not leak it.
 *
 * This is precision-biased: it flags the clear runbook smells (a leading
 * process word, a trailing "flow"/"works", a parenthetical qualifier) and
 * leaves genuine noun phrases alone. It is used both to instruct the generator
 * (prompts) and to catch violations in the post-generation pipeline.
 */

import type { ValidationResult } from "./validate";

/** Unambiguous leading words that signal a process/how-to title. */
const LEADING_PROCESS = new Set(["how", "from"]);

/** Two coordinated gerunds name actions rather than one technical subject. */
const LEADING_COORDINATED_ACTIONS = /^[a-z]+ing\s+and\s+[a-z]+ing\b/i;

const firstWord = (t: string): string => t.split(/\s+/)[0] ?? "";
const lastWord = (t: string): string => t.split(/\s+/).pop() ?? "";

/**
 * Return a human-readable reason the title reads like a runbook, or null if it
 * is an acceptable topic noun.
 */
export function flagRunbookTitle(title: string): string | null {
  const t = title.trim();
  if (!t) return null;

  const lead = firstWord(t).toLowerCase().replace(/[^a-z]/g, "");
  if (
    LEADING_PROCESS.has(lead) ||
    LEADING_COORDINATED_ACTIONS.test(t)
  ) {
    return `Title starts with the process word "${firstWord(t)}" — name the subject (a noun phrase), not the action. e.g. "Boot sequence", not "How npx codewiki boots".`;
  }

  const lower = t.toLowerCase();
  if (/\bflow$/.test(lower) || /\bworks$/.test(lower)) {
    return `Title ends in a process word ("${lastWord(t)}") — drop it and name the topic. e.g. "Page generation", not "Page generation flow".`;
  }

  if (/\([^)]*\)/.test(t)) {
    return `Title contains a parenthetical qualifier — fold it into the page prose, keep the title a clean topic noun. e.g. "Drift detection", not "Drift detection (today vs. planned)".`;
  }

  return null;
}

/** Planning's ordered title errors, shared by Outline, Merge and Scout retries. */
export function runbookTitleIssues(items: readonly { title: string }[]): string[] {
  return items
    .map((item) => {
      const reason = flagRunbookTitle(item.title);
      return reason ? `title "${item.title}": ${reason}` : null;
    })
    .filter((issue): issue is string => issue !== null);
}

/** Pipeline-shaped wrapper: a ValidationResult for the post-generation gate. */
export function validateTitle(title: string): ValidationResult {
  const reason = flagRunbookTitle(title);
  return reason ? { ok: false, errors: [reason] } : { ok: true };
}

/** The rule, phrased for inclusion in a generation prompt. */
export const TITLE_RULE_PROMPT = `Every title must be a **topic noun phrase** naming the page's subject — never a process or a how-to. Do NOT start a title with "How", "From", or a gerund ("Finding…", "Running…", "Generating…"); do NOT end a title with "flow" or "works"; do NOT put a parenthetical qualifier in the title. The page's \`type\` already carries whether it reads as a narrative — a flow page is still titled as a topic. Examples: "Page generation" (not "Page generation flow"), "Boot sequence" (not "How npx codewiki boots"), "Agent detection" (not "Finding and running local agent CLIs"), "Drift detection" (not "Drift detection (today vs. planned)").`;
