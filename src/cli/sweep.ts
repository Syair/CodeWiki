import { refreshFailureMessage } from "@/components/wiki/refresh-failure";
import { resolveAgent } from "@/lib/agents";
import { impactPlanSummary, type ImpactPlan } from "@/lib/drift/impact";
import { planBetween, resolveRevision } from "@/lib/drift/impact-io";
import { systemGit, type GitPort } from "@/lib/git";
import { budgetedAgent, type BudgetExhausted } from "@/lib/wiki/agent-budget";
import { refreshPages, type RefreshPageResult } from "@/lib/wiki/page-refresh";
import { isValidSlug } from "@/lib/wiki/read";
import { selectSweep, type SweepCandidate } from "@/lib/wiki/sweep-selection";
import { readWikiFreshness } from "@/lib/wiki/wiki-freshness";
import { booleanFlag, parseArgs, stringFlag, type ParsedArgs } from "./args";
import { cliAuthority } from "./authority";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { basisBlock } from "./status";
import { SWEEP_SCHEMA_VERSION, type SweepReport } from "./sweep-schema";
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
                        analysis): report which it would refresh and why,
                        which to review by hand, which it excluded, and what
                        it could not see, then sweep the refresh set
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
 * Refresh today recaptures the evidence of every Reference on the Page, not
 * only of those the Agent was shown changing, so an Unattended run would
 * re-attest References no one reviewed. Located refresh (design P10) removes
 * that; until it ships, an Unattended sweep may select but not refresh.
 */
const UNATTENDED_REFRESH_REFUSED =
  "An Unattended run cannot refresh Pages yet: a refresh recaptures the evidence of every " +
  "Reference on a Page, including those the Agent did not change, and only a person may " +
  "vouch for that. Run it from an interactive terminal without --unattended, or add " +
  "--dry-run to see what it would refresh.";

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
  if (refresh && !dryRun && authority === "unattended") {
    io.stderr(`codewiki sweep: ${UNATTENDED_REFRESH_REFUSED}\n`);
    return EXIT.refused;
  }

  // A revision that names no commit is a usage error, found before any reading.
  let revisions: [string, string] | null = null;
  if (since !== undefined) {
    try {
      revisions = await Promise.all([resolveRevision(target.cwd, since), resolveRevision(target.cwd, "HEAD")]);
    } catch (err) {
      throw new CliError(`--since: ${err instanceof Error ? err.message : String(err)}`, EXIT.usage);
    }
  }

  const reading = await readWikiFreshness(target, { git: deps.git });
  if (reading.sweepFailure) {
    io.stderr(`codewiki sweep: ${reading.sweepFailure}\n`);
    return EXIT.refused;
  }
  let impact: ImpactPlan | null = null;
  if (revisions) {
    try {
      impact = await (deps.planBetween ?? planBetween)(target, ...revisions);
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
    ...(impact ? { impact: { ...impactPlanSummary(impact), uncertainty: impact.uncertainty } } : {}),
    caps,
    run: null,
  };

  if (dryRun || selection.selected.length === 0) {
    print(io, args, report);
    return EXIT.ok;
  }

  const resolved = await deps.resolveAgent({
    ...optional("agentId", stringFlag(args, "agent")),
    ...optional("model", stringFlag(args, "model")),
    ...optional("effort", stringFlag(args, "effort")),
    policy: { capacityKey: target.cwd },
  });
  if (!resolved.ok) {
    io.stderr(`codewiki sweep: ${resolved.message}\n`);
    return resolved.reason === "unavailable" || resolved.reason === "none-available"
      ? EXIT.refused
      : EXIT.usage;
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
      return refreshFailureMessage(outcome);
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
  const lines = [
    `Impact of ${impact.revision.before.slice(0, 12)}..${impact.revision.after.slice(0, 12)} ` +
      `(${impact.changed.files} changed file${impact.changed.files === 1 ? "" : "s"}, plan ${impact.planId.slice(0, 12)}): ` +
      `${count(impact.selected.length)} to refresh, ${count(impact.review.length)} to review, ` +
      `${count(impact.excluded.length)} excluded.`,
  ];
  if (impact.fallback) lines.push(`Fell back to every Page that cites a changed file: ${impact.fallback}.`);
  if (impact.review.length > 0) {
    lines.push(
      "Review by hand (reached only through an import):",
      ...impact.review.map((page) => `  ${page.slug} (confidence ${page.confidence})`),
    );
  }
  for (const note of impact.uncertainty) lines.push(`Note: ${note}`);
  return lines;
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
