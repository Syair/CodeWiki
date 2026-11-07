import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { formatCount, formatDuration } from "@/lib/format";
import { REPAIR_ACTIONS } from "@/lib/wiki/freshness/freshness-verdict";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { booleanFlag, parseArgs, stringFlag } from "./args";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { boundedList, SweepReportSchema, type SweepReport } from "./sweep-schema";

export const PR_BODY_USAGE = `Usage: codewiki pr-body --from <sweep.json>

Print a pull request description, in Markdown, for the wiki change a
\`codewiki sweep --refresh --json\` run made: its Run anchor, the Trunk basis,
the wiki's state before the run, each Page's outcome and a reviewer
checklist. A sweep run with \`--since <rev>\` adds its impact plan, and a
checklist item for each Page the plan lists for review by hand.
\`codewiki pr --from <sweep.json>\` uses the same text.

  --from <file>   the sweep's JSON record (a dry run has no outcomes to describe)
`;

export async function prBodyCommand(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const args = parseArgs(argv, { from: "string", help: "boolean" });
  if (booleanFlag(args, "help")) {
    io.stdout(PR_BODY_USAGE);
    return EXIT.ok;
  }
  if (args.positionals.length > 0) {
    throw new CliError(`unexpected argument ${args.positionals[0]} (try --help)`, EXIT.usage);
  }
  const from = stringFlag(args, "from");
  if (from === undefined) throw new CliError("--from <sweep.json> is required", EXIT.usage);
  io.stdout(renderPrBody(await readSweepRecord(from, io.cwd)));
  return EXIT.ok;
}

/**
 * Read and validate a `codewiki sweep --json` record. A dry run is refused:
 * it changed nothing, so there is no wiki change for a PR to describe.
 */
export async function readSweepRecord(path: string, cwd: string): Promise<SweepReport> {
  const file = resolve(cwd, path);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    throw new CliError(
      `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
      EXIT.usage,
    );
  }
  let parsed: ReturnType<typeof SweepReportSchema.safeParse>;
  try {
    parsed = SweepReportSchema.safeParse(JSON.parse(text.replace(/^﻿/, "")));
  } catch {
    throw new CliError(`${file} is not JSON; expected the output of codewiki sweep --json`, EXIT.usage);
  }
  if (!parsed.success) {
    throw new CliError(
      `${file} is not a codewiki sweep --json record this version reads ` +
        `(${parsed.error.issues[0]?.path.join(".") || "root"}: ${parsed.error.issues[0]?.message})`,
      EXIT.usage,
    );
  }
  if (parsed.data.mode === "dry-run") {
    throw new CliError(
      `${file} records a dry run, which changed no Page; run codewiki sweep --refresh --json first`,
      EXIT.usage,
    );
  }
  return parsed.data;
}


/** One table cell: no pipes or line breaks to end the row early. */
function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
}

/**
 * The PR description for one refresh run. Attribution lives here and in the
 * commit's trailers, never in frontmatter (ADR-0060), so it names the Agent,
 * the Run anchor and every Page's outcome, including those the run left
 * alone. Attempt records join it with ADR-0063's unattended sweeps (P13).
 */
export function renderPrBody(report: SweepReport): string {
  const { basis, summary, selection, run, impact } = report;
  const lines: string[] = ["## CodeWiki sweep", ""];

  if (run === null) {
    lines.push("No Page's verdict recommended refresh, so this run changed nothing.", "");
  } else {
    const updated = run.pages.filter((page) => page.status === "updated").length;
    const agent = [run.agent.model, run.agent.effort].filter(Boolean).join(", ");
    lines.push(
      `Refreshed **${updated} of ${formatCount(run.pages.length, "Page")}** with ` +
        `\`${run.agent.id}\`${agent ? ` (${agent})` : ""}` +
        (run.anchor
          ? ` at Run anchor \`${run.anchor.ref}@${run.anchor.sha.slice(0, LABEL_SHA_LENGTH)}\`.`
          : "; the run was refused before it resolved a Run anchor."),
      "",
    );
  }

  lines.push(
    `- Lag counted at \`${basis.trunkBasis?.label ?? `no basis: ${basis.failure ?? "unknown"}`}\`` +
      ` · ${basis.shape}`,
  );
  for (const fact of basis.facts) lines.push(`- ${fact}`);
  if (run) {
    lines.push(
      `- ${formatCount(run.metrics.agentCalls, "Agent call")} · ` +
        `${run.metrics.inputTokens} input / ${run.metrics.outputTokens} output tokens · ` +
        formatDuration(run.metrics.elapsedMs),
    );
  }
  lines.push("");

  const actions = REPAIR_ACTIONS.filter((action) => summary.byAction[action] > 0)
    .map((action) => `${summary.byAction[action]} ${action}`)
    .join(" · ");
  lines.push(
    "### Before the run",
    "",
    `- ${summary.needAttention} of ${formatCount(summary.citingPages, "citing Page")} needed attention` +
      (actions ? ` (${actions})` : ""),
    summary.lag.known > 0
      ? `- Lag p50 ${summary.lag.p50} · p90 ${summary.lag.p90} · max ${summary.lag.max?.commits ?? 0} commits` +
          ` · ${summary.lag.unknown} unknown`
      : `- Lag unknown for ${formatCount(summary.lag.unknown, "Page")}`,
    "",
  );

  if (run && run.pages.length > 0) {
    lines.push("### Pages", "", "| Page | Outcome | Edits | Note |", "| --- | --- | --- | --- |");
    for (const page of run.pages) {
      lines.push(
        `| \`${page.slug}\` | ${page.status} | ${page.editsApplied ?? "–"} | ${cell(page.message)} |`,
      );
    }
    lines.push("");
  }

  const notRun: string[] = [];
  if (run?.stoppedBy) notRun.push(`- Stopped early: ${run.stoppedBy}.`);
  if (selection.deferred.length > 0) {
    notRun.push(
      `- Deferred past --max-pages: ${selection.deferred.map((page) => `\`${page.slug}\``).join(", ")}`,
    );
  }
  for (const skip of selection.skipped) {
    notRun.push(`- \`${skip.slug}\`: ${skip.reason} (${skip.detail})`);
  }
  if (notRun.length > 0) lines.push("### Not refreshed", "", ...notRun, "");

  // The review list exists only in this record (ADR-0068), and on the PR path
  // the record is a file no one opens, so the body is where a person meets it.
  if (impact) {
    const short = (sha: string) => sha.slice(0, LABEL_SHA_LENGTH);
    lines.push(
      "### Impact plan",
      "",
      `- Scoped to \`${short(impact.revision.before)}..${short(impact.revision.after)}\` ` +
        `(${formatCount(impact.changed.files, "changed file")}, plan \`${short(impact.planId)}\`): ` +
        `${impact.selected.length} to refresh, ${impact.review.length} to review, ${impact.excluded.length} excluded`,
    );
    if (!impact.since.ancestor) {
      lines.push(
        `- \`${cell(impact.since.revision)}\` (\`${short(impact.since.commit)}\`) is not an ancestor of HEAD; ` +
          `planned from their merge base, so only HEAD's commits since then count`,
      );
    }
    if (impact.fallback) lines.push(`- Fell back to every Page citing a changed file: ${cell(impact.fallback)}`);
    for (const note of impact.uncertainty) lines.push(`- Note: ${cell(note)}`);
    lines.push("");
  }

  lines.push("### Reviewer checklist", "");
  if (run?.pages.some((page) => page.status === "updated")) {
    lines.push(
      "- [ ] Each refreshed Page's edits match the code" +
        (run.anchor ? ` at \`${run.anchor.ref}@${run.anchor.sha.slice(0, LABEL_SHA_LENGTH)}\`` : ""),
    );
  }
  for (const page of run?.pages ?? []) {
    if (page.status === "revalidation-required") {
      lines.push(
        `- [ ] \`${page.slug}\`: the Agent found it still accurate; if you agree, run ` +
          `\`codewiki revalidate ${page.slug}\` from a terminal`,
      );
    } else if (page.status === "needs-full-repair") {
      lines.push(`- [ ] \`${page.slug}\`: needs a full repair; regenerate it from /wiki/drift`);
    }
  }
  // A review Page's own citations still hash the same, so /wiki/drift may
  // not list it: it is regenerated from its own Page.
  lines.push(
    ...boundedList(
      impact?.review ?? [],
      (page) =>
        `- [ ] \`${page.slug}\`: reached only through an import (confidence ${Number(page.confidence.toFixed(2))}); ` +
        `if it still holds, run \`codewiki revalidate ${page.slug}\` from a terminal, ` +
        `otherwise regenerate it from /wiki/${page.slug}`,
      (n) => `- [ ] And ${formatCount(n, "more Page")} to review, listed in the sweep record (\`impact.review\`)`,
    ),
  );
  lines.push("- [ ] `codewiki index --check` passes", "");
  return lines.join("\n");
}
