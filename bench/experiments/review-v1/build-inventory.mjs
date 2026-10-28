#!/usr/bin/env node
/**
 * Build inventory.jsonl from the triage pass (triage.jsonl, one row per
 * commit in triage-pool.tsv) and Claude's re-check of every row the triage
 * called missed-change or uncertain (REVIEW below). Labels:
 *
 * - confirmed: X changed a contract, a related location L needed adapting and
 *   was not, Y adapted it. Agent-confirmed only; no human has confirmed any.
 * - rejected: not a missed change (self-bug in X's own lines, not a fix, or no
 *   identifiable X), with the triage's category as the reason.
 * - uncertain: plausible but unsettled; the reason says what is unsettled.
 *
 *   node bench/experiments/review-v1/build-inventory.mjs
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const AGENT = "Agent-confirmed (triage subagent)";
const RECHECK = "Agent-confirmed (triage subagent, re-read of X and Y by Claude)";

/** Claude's re-check, keyed by Y's short sha (and X where one Y has two). */
const REVIEW = {
  "667cc36": { label: "confirmed", caseId: "R01" },
  "372dec2": { label: "confirmed", caseId: "R02" },
  "28917ce": { label: "confirmed", caseId: "R03" },
  "2c094d9": { label: "confirmed", caseId: "R04" },
  "6cdf5f8": { label: "confirmed", caseId: "R05", note: "eeb7c2f (/wiki/models) missed the same set later; one fix, kept as one case." },
  "77e5eba": { label: "confirmed", caseId: "R06" },
  "dcec0df": { label: "confirmed", caseId: "R07", note: "Same function as R06 under a different X; kept in R06's partition." },
  "898d133": { label: "confirmed", caseId: "R08", note: "Triage labelled it not-a-fix (perf); the ETag dcec0df added could never answer 304, so X's own behaviour was inert. Re-labelled." },
  "fdb9358": { label: "confirmed", caseId: "R09" },
  "6ec4c8d": { label: "confirmed", caseId: "R10", note: "Y's main fix (the Lag walk retry) is a self-bug of X; only the labels are the missed change." },
  "4e2d120": { label: "confirmed", caseId: "R11" },
  "c0a0777": { label: "uncertain", reason: "Two commits of one PR could be X: 3cc8fd7 made the refusal confirmable, 3e14d12 added the confirm surfaces and skipped these two." },
  "6398377": { label: "rejected", reason: "self-bug: the main fix is 3cc8fd7's own fetchedSince race; the 'undecided' proof is a small secondary adaptation." },
  "e137542": { label: "uncertain", reason: "A wording consequence (advice that contradicts the verdict) rather than a behaviour; the banner half lands in later code (ae77cbe)." },
  "83533cd": { label: "uncertain", reason: "The labels were literals at X; a later refactor (33df70a) centralised them and documented the override as deliberately deferred, so X's omission may be a scoped decision." },
  "359ca7b": { label: "uncertain", reason: "Reads as an incomplete feature (COD-94 acceptance criterion) as much as a missed adaptation of 1a07bfa's snapshot." },
};
/** A second missed change inside dcec0df, carried as its own uncertain row. */
const EXTRA = [
  {
    y: "dcec0df",
    x: "d4a6853",
    label: "uncertain",
    reason: "generatePage's identity re-stamp did not keep `role`; d4a6853 only added the field, so the X that made the omission harmful is a later slice.",
    locations: [{ path: "src/lib/wiki/generate-page.ts", symbol: "generatePage" }],
  },
];

const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const full = (s) => (s ? git("rev-parse", s) : null);
const pages = new Map();
const wikiPagesAt = (sha) => {
  if (!sha) return null;
  if (!pages.has(sha)) pages.set(sha, git("ls-tree", "-r", "--name-only", sha, ".codewiki").split("\n").filter((p) => p.endsWith(".mdx")).length);
  return pages.get(sha);
};

const pool = new Map(
  readFileSync(join(here, "triage-pool.tsv"), "utf8")
    .trim()
    .split("\n")
    .map((l) => l.split("\t"))
    .map(([sha, date, subject]) => [sha, { date, subject }]),
);
const triage = readFileSync(join(here, "triage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

const rows = triage.map((t) => {
  const short = t.y.slice(0, 7);
  const r = REVIEW[short];
  const x = full(t.x);
  const base = {
    y: t.y,
    ySubject: pool.get(t.y)?.subject ?? null,
    yDate: pool.get(t.y)?.date ?? null,
    x,
    cue: "subject matched the fix-word pattern in triage-pool.tsv",
    triageLabel: t.label,
    triageConfidence: t.confidence,
  };
  const history = { codeAtX: x !== null, wikiPagesBeforeX: x ? wikiPagesAt(`${x}^`) : null };
  if (r?.label === "confirmed") {
    return { ...base, status: "confirmed", caseId: r.caseId, reason: t.why, contract: t.contract, locations: t.missedLocations, note: r.note ?? null, confirmedBy: RECHECK, history };
  }
  if (r) return { ...base, status: r.label, reason: r.reason, triageWhy: t.why, locations: t.missedLocations, confirmedBy: RECHECK, history };
  if (t.label === "uncertain") return { ...base, status: "uncertain", reason: t.why, locations: t.missedLocations, confirmedBy: AGENT, history };
  return { ...base, status: "rejected", reason: `${t.label}: ${t.why}`, confirmedBy: AGENT, history };
});
for (const e of EXTRA) {
  const x = full(e.x);
  rows.push({ y: full(e.y), x, cue: "secondary finding while triaging Y", status: e.label, reason: e.reason, locations: e.locations, confirmedBy: RECHECK, history: { codeAtX: true, wikiPagesBeforeX: wikiPagesAt(`${x}^`) } });
}
writeFileSync(join(here, "inventory.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
const count = rows.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
process.stdout.write(`${rows.length} rows ${JSON.stringify(count)}\n`);
