import { agentResolutionOutcome, resolveAgent } from "@/lib/agents/resolve";
import { impactPlanSummary, type ImpactPlan } from "@/lib/drift/impact";
import { planBetween, resolveRevision } from "@/lib/drift/impact-io";
import { systemGit, type GitPort } from "@/lib/git";
import { budgetedAgent, type BudgetExhausted } from "@/lib/agents/agent-budget";
import { mayRefresh, REFRESH_FORBIDDEN } from "@/lib/wiki/caller-authority";
import { refreshPages, type RefreshPageResult } from "@/lib/wiki/page-refresh";
import { resolveProjectAgent } from "@/lib/wiki/project-agent";
import { refreshFailureMessage } from "@/lib/wiki/refresh-failure";
import { isValidSlug } from "@/lib/wiki/read";
import { selectSweep, type SweepCandidate } from "@/lib/wiki/sweep-selection";
import { readWikiFreshness } from "@/lib/wiki/wiki-freshness";
import { booleanFlag, parseArgs, stringFlag, type ParsedArgs } from "./args";
import { cliAuthority } from "./authority";
import { CliError, EXIT, EXIT_FOR_OUTCOME, type CliIo, type ExitCode } from "./io";
import { basisBlock } from "./status";
import { boundedList, SWEEP_SCHEMA_VERSION, type SweepReport } from "./sweep-schema";
import { resolveCliTarget, TARGET_FLAGS } from "./target";

export const SWEEP_USAGE = `Usage: codewiki sweep [--json] [--pages <slug,…> | --since <rev>] [--max-pages N]
       codewiki sweep --refresh [--dry-run] [--agent <id>] [--model <m>] [--effort <e>]
                      [--max-pages N] [--max-agent-calls N] [--max-est-tokens N]
                      [--pages <slug,…> | --since <rev>] [--json] [--unattended]

Select the Pages whose Freshness verdict recommends refresh, most drifted
first, and with --refresh run the Agent on them. A Page the verdict sends to
regenerate, revalidate or investigate, or holds behind a checkout remedy, is
never refreshed by a sweep, even when named. Without --refresh, or with
--dry-run, nothing is written and no Agent is called.

  --refresh             refresh the selected Pages
  --dry-run             with --refresh, report the run without making it
  --pages <slug,…>      only these Pages (each still needs a refresh verdict)
  --since <rev>         only the Pages the commits since <rev> reach (impact
                        analysis, from <rev>'s merge base with HEAD): report
                        which it would refresh and why, which to review by
                        hand, which it excluded, what it could not see and
                        the Agent calls it estimates, then sweep the refresh
                        set
  --max-pages N         refresh at most N Pages; the rest are reported deferred
  --max-agent-calls N   start no Agent call past the Nth
  --max-est-tokens N    start no Agent call that would pass N estimated tokens
  --agent, --model, --effort
                        the Agent to run (default: the first available, at
                        its provider's default model and effort)
  --unattended          run without human authority, as CI does
  --json                print the run record as JSON (schemaVersion ${SWEEP_SCHEMA_VERSION})
  --source, --wiki      the target, as for codewiki status

Exit status: 0 every selected Page was refreshed (or a dry run), 2 the run was
refused before any Agent call, 3 some Pages were not refreshed or a cap
stopped the run.
`;

/** What `sweep` calls out to, swappable so a test runs it without an Agent CLI. */
export type SweepDeps = {
  resolveAgent: typeof resolveAgent;
  refreshPages: typeof refreshPages;
  git: GitPort;
  /** The impact plan `--since` scopes the sweep with; the real one when absent. */
  planBetween?: typeof planBetween;
  /** Where an interrupt (Ctrl-C) comes from; it cancels the Pages not yet started. */
  onInterrupt: (cancel: () => void) => () => void;
};

const defaultDeps: SweepDeps = {
  resolveAgent,
  refreshPages,
  git: systemGit,
  onInterrupt(cancel) {
    process.once("SIGINT", cancel);
    return () => process.off("SIGINT", cancel);
  },
};

/**
 * Where a terminal's human confirms missing evidence: a sweep takes no
 * confirmation (it answers one Page's refusal), so it is given on the Page,
 * and the sweep run again.
 */
const CONFIRM_THEN_SWEEP =
  "A person confirms it on the Page in CodeWiki (its freshness dialog); then run the sweep again.";

export async function sweepCommand(
  argv: readonly string[],
  io: CliIo,
  deps: SweepDeps = defaultDeps,
): Promise<ExitCode> {
  const args = parseArgs(argv, {
    ...TARGET_FLAGS,
    json: "boolean",
    refresh: "boolean",
    "dry-run": "boolean",
    unattended: "boolean",
    pages: "string",
    since: "string",
    "max-pages": "string",
    "max-agent-calls": "string",
    "max-est-tokens": "string",
    agent: "string",
    model: "string",
    effort: "string",
    help: "boolean",
  });
  if (booleanFlag(args, "help")) {
    io.stdout(SWEEP_USAGE);
    return EXIT.ok;
  }
  if (args.positionals.length > 0) {
    throw new CliError(`unexpected argument ${args.positionals[0]} (try --help)`, EXIT.usage);
  }
  const refresh = booleanFlag(args, "refresh");
  const dryRun = booleanFlag(args, "dry-run") || !refresh;
  if (!refresh) {
    for (const flag of ["agent", "model", "effort", "max-agent-calls", "max-est-tokens"]) {
      if (args.flags[flag] !== undefined) {
        throw new CliError(`--${flag} applies only with --refresh`, EXIT.usage);
      }
    }
  }
  const pages = slugList(args);
  const since = stringFlag(args, "since");
  if (since !== undefined && pages) {
    throw new CliError("--since and --pages both choose the Pages; use one", EXIT.usage);
  }
  const caps = {
    maxPages: positiveInt(args, "max-pages"),
    maxAgentCalls: positiveInt(args, "max-agent-calls"),
    maxEstTokens: positiveInt(args, "max-est-tokens"),
  };
  const target = await resolveCliTarget(args, io);
  const authority = cliAuthority(io, { unattended: booleanFlag(args, "unattended") });
  // refreshPages refuses such a caller itself; answering here first keeps
  // the run from reading every Page only to be told no.
  if (refresh && !dryRun && !mayRefresh(authority)) {
    io.stderr(
      `codewiki sweep: ${REFRESH_FORBIDDEN} Run it from an interactive terminal without ` +
        "--unattended, or add --dry-run to see what it would refresh.\n",
    );
    return EXIT.refused;
  }

  // A revision that names no commit is a usage error, found before any reading.
  let revisions: [string, string] | null = null;
  let sinceRecord: NonNullable<SweepReport["impact"]>["since"] | null = null;
  if (since !== undefined) {
    let commit: string;
    let head: string;
    try {
      [commit, head] = await Promise.all([
        resolveRevision(target.cwd, since, deps.git),
        resolveRevision(target.cwd, "HEAD", deps.git),
      ]);
    } catch (err) {
      throw new CliError(`--since: ${err instanceof Error ? err.message : String(err)}`, EXIT.usage);
    }
    // "The commits since <rev>" are those `git log <rev>..HEAD` lists. A tree
    // diff from <rev> itself would also count, reversed, every change <rev>
    // made after it diverged from HEAD (`--since origin/main` on a branch
    // main has moved past), and widen the scope with Pages this branch never
    // touched. So the plan runs from the merge base, as `git diff <rev>...HEAD`.
    const bases = await deps.git.mergeBases(target.cwd, commit, head);
    if (!bases.ok) {
      io.stderr(`codewiki sweep: --since: git could not find where ${since} and HEAD diverge (${bases.cause})\n`);
      return EXIT.refused;
    }
    const [base, ...others] = bases.value;
    if (base === undefined) {
      throw new CliError(
        `--since: ${since} shares no history with HEAD in this clone (a shallow clone may need more history fetched)`,
        EXIT.usage,
      );
    }
    if (others.length > 0) {
      throw new CliError(
        `--since: ${since} and HEAD have ${bases.value.length} merge bases ` +
          `(${bases.value.map((sha) => sha.slice(0, 12)).join(", ")}); name one of them instead`,
        EXIT.usage,
      );
    }
    revisions = [base, head];
    sinceRecord = { revision: since, commit, ancestor: base === commit };
  }

  const reading = await readWikiFreshness(target, { git: deps.git });
  if (reading.sweepFailure) {
    io.stderr(`codewiki sweep: ${reading.sweepFailure}\n`);
    return EXIT.refused;
  }
  let impact: ImpactPlan | null = null;
  if (revisions) {
    try {
      impact = await (deps.planBetween ?? planBetween)(target, ...revisions, undefined, deps.git);
    } catch (err) {
      io.stderr(`codewiki sweep: impact analysis failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return EXIT.refused;
    }
  }
  // The plan's refresh set scopes the sweep. Each Page still needs a refresh
  // verdict: one the plan picked that the verdict will not refresh is
  // reported as skipped, with what the verdict recommends instead.
  const scope = pages ?? impact?.selected.map((page) => page.slug);
  const selection = selectSweep(reading.rows, {
    ...(scope ? { pages: scope } : {}),
    ...(caps.maxPages !== null ? { maxPages: caps.maxPages } : {}),
  });
  const report: SweepReport = {
    schemaVersion: SWEEP_SCHEMA_VERSION,
    mode: dryRun ? "dry-run" : "refresh",
    target: { source: target.cwd, wiki: target.wikiDir },
    authority,
    basis: await basisBlock(reading, deps.git),
    summary: reading.summary,
    selection: {
      selected: selection.selected,
      skipped: selection.skipped.map(({ slug, reason }) =>
        reason.kind === "not-found"
          ? { slug, reason: "not-found", detail: "No Page has this slug." }
          : { slug, reason: reason.action ?? "none", detail: reason.headline },
      ),
      deferred: selection.deferred,
    },
    ...(impact && sinceRecord
      ? { impact: { ...impactPlanSummary(impact), since: sinceRecord, uncertainty: impact.uncertainty } }
      : {}),
    caps,
    run: null,
  };

  if (dryRun || selection.selected.length === 0) {
    print(io, args, report);
    return EXIT.ok;
  }

  const resolved = await resolveProjectAgent(
    target,
    {
      ...optional("agentId", stringFlag(args, "agent")),
      ...optional("model", stringFlag(args, "model")),
      ...optional("effort", stringFlag(args, "effort")),
    },
    { resolve: deps.resolveAgent },
  );
  if (!resolved.ok) {
    io.stderr(`codewiki sweep: ${resolved.message}\n`);
    return EXIT_FOR_OUTCOME[agentResolutionOutcome(resolved.reason)];
  }

  const abort = new AbortController();
  let interrupted = false;
  const stopListening = deps.onInterrupt(() => {
    interrupted = true;
    abort.abort();
  });
  const budget = budgetedAgent(
    resolved.agent,
    {
      ...(caps.maxAgentCalls !== null ? { maxCalls: caps.maxAgentCalls } : {}),
      ...(caps.maxEstTokens !== null ? { maxEstTokens: caps.maxEstTokens } : {}),
    },
    abort,
  );
  let result: Awaited<ReturnType<typeof refreshPages>>;
  try {
    result = await deps.refreshPages({
      agent: budget.agent,
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      authority,
      git: deps.git,
      slugs: selection.selected.map((page) => page.slug),
      abortSignal: abort.signal,
      onProgress(progress) {
        if (progress.status === "done") {
          io.stderr(`  ${progress.result.status.padEnd(22)} ${progress.slug}\n`);
        }
      },
    });
  } finally {
    stopListening();
  }

  const stoppedBy: BudgetExhausted | "interrupted" | null =
    budget.exhausted() ?? (interrupted ? "interrupted" : null);
  report.run = {
    agent: { id: resolved.agent.id, model: resolved.agent.model, effort: resolved.agent.effort },
    anchor: result.anchor,
    stoppedBy,
    metrics: {
      agentCalls: result.metrics.agentCalls,
      inputTokens: result.metrics.inputTokens,
      outputTokens: result.metrics.outputTokens,
      elapsedMs: result.metrics.elapsedMs,
    },
    pages: result.pages.map(({ slug, result: outcome }) => ({
      slug,
      status: outcome.status,
      message: outcomeMessage(outcome),
      editsApplied: outcome.status === "updated" ? outcome.editsApplied : null,
    })),
  };
  print(io, args, report);

  if (result.anchor === null) return EXIT.refused;
  const complete =
    stoppedBy === null &&
    selection.deferred.length === 0 &&
    result.pages.every(({ result: outcome }) => outcome.status === "updated");
  return complete ? EXIT.ok : EXIT.partial;
}

function outcomeMessage(outcome: RefreshPageResult): string {
  switch (outcome.status) {
    case "updated":
      return `Refreshed ${outcome.editsApplied} localized edit${outcome.editsApplied === 1 ? "" : "s"}.`;
    case "revalidation-required":
      return (
        outcome.summary ||
        "The Agent believes the Page remains accurate; a person may Revalidate it."
      );
    default:
      return refreshFailureMessage(outcome, CONFIRM_THEN_SWEEP);
  }
}

function print(io: CliIo, args: ParsedArgs, report: SweepReport): void {
  io.stdout(booleanFlag(args, "json") ? `${JSON.stringify(report, null, 2)}\n` : sweepText(report));
}

export function sweepText(report: SweepReport): string {
  const lines: string[] = [];
  const { selection } = report;
  const count = (n: number) => `${n} Page${n === 1 ? "" : "s"}`;
  const describe = (page: SweepCandidate) =>
    `  ${page.slug} (${Math.round(page.staleRatio * 100)}% drifted, ` +
    `${page.lagCommits === null ? "Lag unknown" : `Lag ${page.lagCommits}`})`;
  if (report.impact) lines.push(...impactText(report.impact, count));
  if (report.run === null) {
    lines.push(
      selection.selected.length === 0
        ? "No Page's verdict recommends refresh."
        : `${report.mode === "dry-run" ? "Would refresh" : "Refreshing"} ${count(selection.selected.length)}:`,
      ...selection.selected.map(describe),
    );
    // The plan estimates before the Freshness verdicts and --max-pages, both
    // applied here; say what this sweep itself hands on when the two differ.
    if (report.impact && selection.selected.length !== report.impact.estimate.agentCalls) {
      const handed = selection.selected.length;
      lines.push(
        `This sweep hands ${count(handed)} to an Agent` +
          (handed < report.impact.estimate.agentCalls
            ? "; the plan's other selections were skipped by their verdicts or deferred."
            : ", more than the plan estimates."),
      );
    }
  } else {
    const { run } = report;
    const updated = run.pages.filter((page) => page.status === "updated").length;
    lines.push(
      `Refreshed ${updated} of ${count(run.pages.length)} with ${run.agent.id}` +
        (run.anchor ? ` at ${run.anchor.ref}@${run.anchor.sha.slice(0, 12)}` : "") +
        ` (${run.metrics.agentCalls} Agent calls).`,
    );
    for (const page of run.pages) {
      if (page.status !== "updated") lines.push(`  ${page.status}: ${page.slug}: ${page.message}`);
    }
    if (run.stoppedBy) lines.push(`Stopped early: ${run.stoppedBy}.`);
  }
  if (selection.deferred.length > 0) {
    lines.push(`Deferred past --max-pages: ${count(selection.deferred.length)}.`);
  }
  for (const skip of selection.skipped) {
    lines.push(`Not refreshed: ${skip.slug} (${skip.reason}: ${skip.detail})`);
  }
  return lines.join("\n") + "\n";
}

/**
 * The plan's verdicts before the sweep's own: the Pages the plan routes to
 * refresh are then filtered by their Freshness verdicts as with `--pages`.
 */
function impactText(impact: NonNullable<SweepReport["impact"]>, count: (n: number) => string): string[] {
  const rest = (n: number) => `  … and ${n} more (see --json)`;
  const lines = [
    `Impact of ${impact.revision.before.slice(0, 12)}..${impact.revision.after.slice(0, 12)} ` +
      `(${impact.changed.files} changed file${impact.changed.files === 1 ? "" : "s"}, plan ${impact.planId.slice(0, 12)}): ` +
      `${count(impact.selected.length)} to refresh, ${count(impact.review.length)} to review, ` +
      `${count(impact.excluded.length)} excluded.`,
  ];
  if (!impact.since.ancestor) lines.push(divergedNote(impact));
  if (impact.fallback) lines.push(`Fell back to every Page that cites a changed file: ${impact.fallback}.`);
  if (impact.selected.length > 0) {
    lines.push(
      "Selected by the plan:",
      ...boundedList(impact.selected, (page) => `  ${page.slug} (${page.reason}, confidence ${confidence(page.confidence)})`, rest),
    );
  }
  if (impact.review.length > 0) {
    lines.push(
      "Review by hand (reached only through an import):",
      ...boundedList(impact.review, (page) => `  ${page.slug} (confidence ${confidence(page.confidence)})`, rest),
    );
  }
  if (impact.revalidate.length > 0) {
    lines.push(
      "Revalidate without an Agent (stale only through noise):",
      ...boundedList(impact.revalidate, (slug) => `  ${slug}`, rest),
    );
  }
  if (impact.excluded.length > 0) {
    const byReason = new Map<string, number>();
    for (const page of impact.excluded) byReason.set(page.reason, (byReason.get(page.reason) ?? 0) + 1);
    lines.push(
      `Excluded: ${[...byReason].sort(([a], [b]) => (a < b ? -1 : 1)).map(([reason, n]) => `${n} ${reason}`).join(", ")}.`,
      ...boundedList(impact.excluded, (page) => `  ${page.slug} (${page.reason})`, rest),
    );
  }
  lines.push(estimateText(impact.estimate));
  for (const note of impact.uncertainty) lines.push(`Note: ${note}`);
  return lines;
}

/** Where a diverged `--since` was planned from, which the range alone does not say. */
function divergedNote(impact: NonNullable<SweepReport["impact"]>): string {
  return (
    `${impact.since.revision} (${impact.since.commit.slice(0, 12)}) is not an ancestor of HEAD: ` +
    `planned from their merge base ${impact.revision.before.slice(0, 12)}, so only HEAD's commits since then count.`
  );
}

function estimateText(estimate: NonNullable<SweepReport["impact"]>["estimate"]): string {
  const calls = (n: number) => `${n} Agent call${n === 1 ? "" : "s"}`;
  const avoided = estimate.agentCallsAvoided;
  const against =
    avoided === 0
      ? "as many as"
      : `${calls(Math.abs(avoided))} (~${Math.abs(estimate.inputTokensAvoided)} tokens) ${avoided > 0 ? "fewer" : "more"} than`;
  const turnedAway = estimate.turnedAway
    ? ` ${estimate.turnedAway} selected Page${estimate.turnedAway === 1 ? "" : "s"} a Refresh would turn away before any Agent call.`
    : "";
  return (
    `Plan estimate, before Freshness verdicts and caps: ${calls(estimate.agentCalls)}, ~${estimate.inputTokens} input tokens; ` +
    `${against} refreshing every Page that cites a changed file.${turnedAway}`
  );
}

/** A confidence as the policy states them: two places at most. */
function confidence(value: number): string {
  return String(Number(value.toFixed(2)));
}

function slugList(args: ParsedArgs): string[] | undefined {
  const raw = stringFlag(args, "pages");
  if (raw === undefined) return undefined;
  const slugs = raw.split(",").map((slug) => slug.trim()).filter(Boolean);
  const invalid = slugs.find((slug) => !isValidSlug(slug));
  if (slugs.length === 0 || invalid !== undefined) {
    throw new CliError(
      invalid === undefined ? "--pages names no Page" : `--pages: ${invalid} is not a Page slug`,
      EXIT.usage,
    );
  }
  return slugs;
}

function positiveInt(args: ParsedArgs, name: string): number | null {
  const raw = stringFlag(args, name);
  if (raw === undefined) return null;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new CliError(`--${name} expects a positive whole number`, EXIT.usage);
  }
  return value;
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}
