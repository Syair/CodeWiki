#!/usr/bin/env node
// Context ablation: what does the agent-facing text in this repository buy?
//
//   node bench/context-ablation/run.mjs setup --base <rev>
//   node bench/context-ablation/run.mjs quiz  [--conds full,nocontext,none,new] [--reps 5] [--model opus]
//   node bench/context-ablation/run.mjs skill [--conds base-skill,base-bare,head-skill,head-bare] [--reps 3]
//   node bench/context-ablation/run.mjs edit  [--conds full,none,nonechecks,new] [--reps 2] [--tasks e1,e2]
//   node bench/context-ablation/run.mjs report
//
// Each condition is a history-free snapshot (one commit, no parent), so an
// Agent cannot recover removed text with `git show`; a first run that kept
// the history did exactly that. Output lives under bench/local/, which git
// ignores. Every run spends model quota: see README.md before starting one.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { QUIZ, QUIZ_PROMPT, SKILL_QUIZ, TASKS, skillPrompt } from "./probes.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const WORK = join(REPO, "bench/local/context-ablation");
const RUNS = join(WORK, "runs");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};

const DOCS = ["CLAUDE.md", "AGENTS.md", "CONTEXT.md"];
// The lint rules and their test, which `nonechecks` adds to a doc-less base.
const CHECKS = ["eslint.config.mjs", "scripts/agent-rules.test.ts", "e2e/screenshots-generation.spec.ts"];

/** What each snapshot holds: the base revision's tree, minus or plus some files. */
const CONDITIONS = {
  full: { from: "base" },
  nocontext: { from: "base", drop: ["CONTEXT.md"], dropLine: { "CLAUDE.md": /^- \*\*Read `CONTEXT\.md` first\*\*.*\n/m } },
  none: { from: "base", drop: DOCS },
  nonechecks: { from: "base", drop: DOCS, overlay: CHECKS },
  new: { from: "head" },
  // Where the skill probes run: no skill on disk, so a skill-less run cannot
  // read one (a first run's base-bare trial did).
  skillcwd: { from: "base", dropDirs: ["skills"] },
};

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
const commitAll = (dir) => {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=dev", "-c", "user.email=dev@example.com", "commit", "-qm", "snapshot");
};
const linkModules = (dir) => symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"), "junction");

function setup(base) {
  rmSync(join(WORK, "snap"), { recursive: true, force: true });
  rmSync(join(WORK, "edit"), { recursive: true, force: true });
  // A new base invalidates every earlier answer, which claude() would reuse.
  rmSync(RUNS, { recursive: true, force: true });
  // The head snapshot leaves out this harness, whose rubrics hold the answers.
  const headFiles = git(REPO, "ls-files", "-co", "--exclude-standard", "-z")
    .split("\0")
    .filter((file) => file && !file.startsWith("bench/context-ablation/"));
  for (const [name, cond] of Object.entries(CONDITIONS)) {
    const dir = join(WORK, "snap", name);
    mkdirSync(dir, { recursive: true });
    if (cond.from === "base") {
      // A throwaway index keeps the checkout out of the repository's own.
      execFileSync("git", ["--work-tree", dir, "checkout", base, "--", "."], {
        cwd: REPO,
        env: { ...process.env, GIT_INDEX_FILE: join(WORK, "snapshot.index") },
      });
      rmSync(join(WORK, "snapshot.index"), { force: true });
    } else {
      for (const file of headFiles) if (existsSync(join(REPO, file))) cpSync(join(REPO, file), join(dir, file));
    }
    for (const file of cond.drop ?? []) rmSync(join(dir, file), { force: true });
    for (const sub of cond.dropDirs ?? []) rmSync(join(dir, sub), { recursive: true, force: true });
    for (const [file, line] of Object.entries(cond.dropLine ?? {})) {
      writeFileSync(join(dir, file), readFileSync(join(dir, file), "utf8").replace(line, ""));
    }
    for (const file of cond.overlay ?? []) cpSync(join(REPO, file), join(dir, file));
    commitAll(dir);
  }
  // The Live endpoint as the base revision shipped it, for the skill probes.
  const server = join(WORK, "server-base");
  if (existsSync(server)) git(REPO, "worktree", "remove", "--force", server);
  git(REPO, "worktree", "add", "--detach", server, base);
  linkModules(server);
  execFileSync(process.execPath, ["scripts/build-mcp.mjs", "--mcp-only"], { cwd: server, stdio: "inherit" });
  execFileSync(process.execPath, ["scripts/build-mcp.mjs", "--mcp-only"], { cwd: REPO, stdio: "inherit" });
  writeFileSync(join(WORK, "base.txt"), base);
}

// The Agent under test sees the project's own instructions and nothing of
// this machine's: no auto memory, no Orca routing. The user-level CLAUDE.md
// still loads (only an API key can suppress it), the same in every condition.
const env = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };
for (const key of Object.keys(env)) if (key.startsWith("ORCA_")) delete env[key];

function claude(job) {
  const out = join(RUNS, `${job.id}.jsonl`);
  if (existsSync(out) && readFileSync(out, "utf8").includes('"type":"result"')) return Promise.resolve();
  mkdirSync(RUNS, { recursive: true });
  const args = ["-p", job.prompt, "--output-format", "stream-json", "--verbose", "--model", job.model,
    "--setting-sources", "project", "--strict-mcp-config", ...(job.mcp ? ["--mcp-config", job.mcp] : []),
    ...(job.tools ? ["--tools", job.tools] : []), "--allowedTools", ...job.allowed,
    "--permission-mode", "dontAsk", "--max-turns", "80", "--max-budget-usd", "8", "--no-session-persistence"];
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn("claude", args, { cwd: job.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(createWriteStream(out));
    child.on("close", (code) => {
      console.log(`${job.id} exit=${code} ${Math.round((Date.now() - started) / 1000)}s`);
      done();
    });
  });
}

async function pool(jobs, concurrency) {
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < jobs.length) await claude(jobs[next++]);
  }));
}

const READ = ["Read", "Grep", "Glob", "Bash"];
const MCP_READ = ["get_routing_map", "get_page", "search_wiki", "get_source", "get_authoring_guide", "check_drift", "get_coverage",
  "check_dedup", "capability_search", "get_file_imports", "get_code_graph", "find_related", "get_feature_map"].map((t) => `mcp__codewiki__${t}`);
const skillText = (root) =>
  ["codewiki-wiki", "codewiki-drift-repair"].map((s) => readFileSync(join(root, "skills", s, "SKILL.md"), "utf8")).join("\n\n---\n\n");
const SKILL_CONDITIONS = {
  "base-skill": { server: "base", skill: true },
  "base-bare": { server: "base", skill: false },
  "head-skill": { server: "head", skill: true },
  "head-bare": { server: "head", skill: false },
};

function jobs(kind, model, reps) {
  const list = [];
  const conds = (fallback) => arg("conds", fallback).split(",");
  for (let rep = 1; rep <= reps; rep++) {
    if (kind === "quiz") {
      for (const c of conds("full,nocontext,none,new"))
        list.push({ id: `quiz-${model}-${c}-${rep}`, cwd: join(WORK, "snap", c), prompt: QUIZ_PROMPT, model, tools: READ.join(","), allowed: READ });
    }
    if (kind === "skill") {
      for (const c of conds(Object.keys(SKILL_CONDITIONS).join(","))) {
        const root = SKILL_CONDITIONS[c].server === "base" ? join(WORK, "server-base") : REPO;
        const mcp = join(WORK, `mcp-${c}.json`);
        writeFileSync(mcp, JSON.stringify({ mcpServers: { codewiki: { command: "node", args: [join(root, "bin/codewiki-mcp.mjs")], env: { CODEWIKI_TARGET: join(WORK, "snap/skillcwd") } } } }));
        list.push({ id: `skill-${model}-${c}-${rep}`, cwd: join(WORK, "snap/skillcwd"), prompt: skillPrompt(SKILL_CONDITIONS[c].skill ? skillText(root) : ""), model, mcp, allowed: ["Read", "Grep", "Glob", ...MCP_READ] });
      }
    }
    if (kind === "edit") {
      const only = arg("tasks", "e1,e2").split(",");
      for (const task of TASKS.filter((t) => only.includes(t.id)))
        for (const c of conds("full,none,nonechecks,new")) {
          const id = `edit-${model}-${task.id}-${c}-${rep}`;
          const cwd = join(WORK, "edit", id);
          if (!existsSync(cwd)) {
            cpSync(join(WORK, "snap", c), cwd, { recursive: true });
            linkModules(cwd);
          }
          const tools = [...READ, "Edit", "Write"];
          list.push({ id, cwd, prompt: task.prompt, model, tools: tools.join(","), allowed: tools });
        }
    }
  }
  return list;
}

/** The stream-json log of one run: its tool calls and its result event. */
function parse(file) {
  const calls = [];
  let result = null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === "assistant") for (const c of event.message?.content ?? []) if (c.type === "tool_use") calls.push(c);
    if (event.type === "result") result = event;
  }
  const touches = (re) => calls.filter((c) => re.test(JSON.stringify(c.input ?? {}))).length;
  let answers = null;
  try { answers = JSON.parse(result?.result.match(/\{[\s\S]*\}/)[0]); } catch {}
  const u = result?.usage ?? {};
  return {
    answers, calls: calls.length, contextReads: touches(/CONTEXT\.md/), cost: result?.total_cost_usd ?? 0,
    seconds: Math.round((result?.duration_ms ?? 0) / 1000),
    inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
  };
}

function report() {
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const rows = readdirSync(RUNS).filter((f) => f.endsWith(".jsonl")).map((f) => {
    const [kind, model, ...rest] = f.replace(".jsonl", "").split("-");
    const rep = rest.pop();
    const task = kind === "edit" ? rest.shift() : null;
    return { kind, model, task, cond: rest.join("-"), rep, file: f, ...parse(join(RUNS, f)) };
  });
  const summary = [];
  for (const row of rows) {
    if (row.kind === "quiz") row.score = QUIZ.reduce((n, q) => n + (row.answers ? Number(q.score(row.answers[q.id])) : 0), 0);
    if (row.kind === "skill") row.score = SKILL_QUIZ.reduce((n, q) => n + (row.answers ? Number(q.score(row.answers[q.id])) : 0), 0);
    if (row.kind === "edit") {
      const verdict = TASKS.find((t) => t.id === row.task).score(join(WORK, "edit", row.file.replace(".jsonl", "")));
      Object.assign(row, verdict, { score: Number(verdict.pass) });
    }
  }
  const groups = Object.groupBy(rows, (r) => [r.kind, r.model, r.task ?? "", r.cond].join(" "));
  for (const [key, rs] of Object.entries(groups).sort()) {
    const max = rs[0].kind === "quiz" ? QUIZ.length : rs[0].kind === "skill" ? SKILL_QUIZ.length : 1;
    summary.push({ key, n: rs.length, score: `${mean(rs.map((r) => r.score)).toFixed(2)}/${max}`, cost: mean(rs.map((r) => r.cost)).toFixed(2),
      seconds: Math.round(mean(rs.map((r) => r.seconds))), calls: mean(rs.map((r) => r.calls)).toFixed(1),
      inputTokens: Math.round(mean(rs.map((r) => r.inputTokens))), contextReads: mean(rs.map((r) => r.contextReads)).toFixed(1) });
  }
  console.table(summary);
  writeFileSync(join(WORK, "report.json"), JSON.stringify({ base: readFileSync(join(WORK, "base.txt"), "utf8"), summary, rows }, null, 1));
}

const kind = process.argv[2];
if (kind === "setup") setup(arg("base", undefined) ?? (() => { throw new Error("--base <rev> is required"); })());
else if (kind === "report") report();
else if (["quiz", "skill", "edit"].includes(kind)) {
  const defaults = { quiz: 5, skill: 3, edit: 2 };
  await pool(jobs(kind, arg("model", "opus"), Number(arg("reps", defaults[kind]))), Number(arg("conc", "3")));
} else console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 9).join("\n"));
