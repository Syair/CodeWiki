#!/usr/bin/env node
/**
 * Review v1, stage 0: mine candidate missed-change cases (X introduced a
 * contract change, a later Y adapted a location X left alone) from git
 * history and the GitHub PR record. Recall only: every signal here
 * (fix keywords, time proximity, a later commit touching a new file) is a
 * reason to read a pair, never evidence that X missed anything. Labels come
 * from reading X, Y and the code (inventory.jsonl), not from this script.
 *
 * Read-only toward the repository: git log/diff/blame and `gh` reads only.
 *
 *   node bench/experiments/review-v1/mine-candidates.mjs [--commits 200] [--prs 120] [--out <file>]
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const COMMITS = Number(opt("commits", "200"));
const PRS = Number(opt("prs", "120"));
const OUT = opt("out", join(here, "candidates-raw.jsonl"));
/** Commits before Y considered as its X when they touched one of Y's files. */
const WINDOW = 40;

const FIX_SIGNAL =
  /\b(fix(es|ed)?|regress\w*|revert\w*|forg[eo]t\w*|miss(ed|ing)?|broke|broken|restore\w*|wrong|bug|correct\w*|again|stop\w*|keep|guard|follow[- ]?up|review fix\w*|still|instead|no longer|don't|do not)\b/i;

function git(...a) {
  return execFileSync("git", a, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}
function gh(...a) {
  try {
    return execFileSync("gh", a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    return { error: String(err?.stderr ?? err) };
  }
}

/** Files a commit changed, with renames kept as {path, oldPath}. */
function changedFiles(sha) {
  const out = git("diff-tree", "--no-commit-id", "-r", "-M", "--name-status", `${sha}^`, sha);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, a, b] = line.split("\t");
      return status.startsWith("R") ? { status: "R", oldPath: a, path: b } : { status: status[0], path: a };
    });
}

/** Old-side line ranges a commit deleted or rewrote in one file. */
function oldHunks(sha, file) {
  const out = git("diff", "-U0", `${sha}^`, sha, "--", file);
  const ranges = [];
  for (const m of out.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const start = Number(m[1]);
    const len = m[2] === undefined ? 1 : Number(m[2]);
    if (len > 0) ranges.push([start, start + len - 1]);
  }
  return ranges;
}

/** Commits that last touched the lines Y rewrote (SZZ-style), per file. */
function blameIntroducers(sha, file) {
  const found = new Map();
  for (const [a, b] of oldHunks(sha, file).slice(0, 40)) {
    let out;
    try {
      out = git("blame", "-l", "-s", "-L", `${a},${b}`, `${sha}^`, "--", file);
    } catch {
      continue;
    }
    for (const line of out.split("\n").filter(Boolean)) {
      const intro = line.slice(0, 40).replace(/^\^/, "");
      found.set(intro, (found.get(intro) ?? 0) + 1);
    }
  }
  return found;
}

const log = git("log", "--no-merges", `-${COMMITS}`, "--format=%H%x1f%ad%x1f%s%x1f%b%x1e", "--date=iso-strict")
  .split("\x1e")
  .map((r) => r.trim())
  .filter(Boolean)
  .map((r) => {
    const [sha, date, subject, body] = r.split("\x1f");
    return { sha, date, subject, body: body ?? "" };
  });
const order = new Map(log.map((c, i) => [c.sha, i]));
const filesOf = new Map();
const files = (sha) => {
  if (!filesOf.has(sha)) filesOf.set(sha, changedFiles(sha));
  return filesOf.get(sha);
};

const rows = [];
for (const y of log) {
  const text = `${y.subject}\n${y.body}`;
  const keyword = text.match(FIX_SIGNAL)?.[0] ?? null;
  const revertOf = text.match(/This reverts commit ([0-9a-f]{40})/)?.[1] ?? null;
  if (!keyword && !revertOf) continue;
  const yFiles = files(y.sha);
  const yPaths = new Set(yFiles.map((f) => f.path));

  const introducers = new Map();
  for (const f of yFiles.filter((f) => f.status === "M" || f.status === "R")) {
    for (const [intro, lines] of blameIntroducers(y.sha, f.oldPath ?? f.path)) {
      const entry = introducers.get(intro) ?? { lines: 0, files: new Set() };
      entry.lines += lines;
      entry.files.add(f.path);
      introducers.set(intro, entry);
    }
  }

  const yi = order.get(y.sha);
  const xs = new Map();
  const consider = (sha, why) => {
    if (sha === y.sha) return;
    const row = xs.get(sha) ?? { sha, signals: new Set() };
    row.signals.add(why);
    xs.set(sha, row);
  };
  for (const [intro, e] of introducers) {
    if (order.has(intro)) consider(intro, `blame:${e.lines}l`);
  }
  for (let i = yi + 1; i < Math.min(log.length, yi + 1 + WINDOW); i++) {
    const x = log[i];
    const shared = files(x.sha).filter((f) => yPaths.has(f.path)).length;
    if (shared > 0) consider(x.sha, `window:${i - yi}`);
  }
  if (revertOf) consider(revertOf, "revert");

  for (const x of xs.values()) {
    const xc = log[order.get(x.sha)] ?? { sha: x.sha, subject: git("log", "-1", "--format=%s", x.sha).trim() };
    const xPaths = new Set(files(x.sha).map((f) => f.path));
    const newToY = [...yPaths].filter((p) => !xPaths.has(p));
    const shared = [...yPaths].filter((p) => xPaths.has(p));
    rows.push({
      source: "history",
      x: x.sha,
      xSubject: xc.subject,
      y: y.sha,
      ySubject: y.subject,
      yDate: y.date,
      keyword,
      distance: order.has(x.sha) ? order.get(x.sha) - yi : null,
      signals: [...x.signals],
      sharedFiles: shared,
      yFilesNotInX: newToY,
    });
  }
}

/** PR-internal follow-ups: commits after a PR's first one that answer review. */
const prs = gh("pr", "list", "--state", "merged", "--limit", String(PRS), "--json", "number,title,mergedAt");
const prRows = [];
if (typeof prs === "string") {
  for (const pr of JSON.parse(prs)) {
    const detail = gh("pr", "view", String(pr.number), "--json", "commits,reviews,comments");
    if (typeof detail !== "string") {
      prRows.push({ source: "pr", pr: pr.number, title: pr.title, error: detail.error });
      continue;
    }
    const d = JSON.parse(detail);
    const inline = gh("api", `repos/Syair/CodeWiki/pulls/${pr.number}/comments`, "--jq", "length");
    const commits = d.commits.map((c) => ({ sha: c.oid, subject: c.messageHeadline }));
    const followUps = commits
      .map((c, i) => ({ ...c, index: i }))
      .filter((c) => c.index > 0 && FIX_SIGNAL.test(c.subject));
    prRows.push({
      source: "pr",
      pr: pr.number,
      title: pr.title,
      mergedAt: pr.mergedAt,
      commits: commits.length,
      reviews: d.reviews.length,
      issueComments: d.comments.length,
      inlineComments: typeof inline === "string" ? Number(inline.trim()) : null,
      followUps: followUps.map((c) => ({ sha: c.sha, subject: c.subject, before: commits[c.index - 1].sha })),
    });
  }
}

const out = [...rows, ...prRows].map((r) => JSON.stringify(r)).join("\n") + "\n";
writeFileSync(OUT, out);
const ys = new Set(rows.map((r) => r.y));
process.stdout.write(
  `scanned ${log.length} non-merge commits (${log.at(-1)?.date} .. ${log[0]?.date}); ` +
    `${ys.size} with a fix signal produced ${rows.length} X->Y pairs; ` +
    `${prRows.length} merged PRs, ${prRows.reduce((n, p) => n + (p.followUps?.length ?? 0), 0)} in-PR follow-up commits\n` +
    `wrote ${OUT}\n`,
);
