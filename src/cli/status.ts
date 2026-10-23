import { systemGit, type GitPort } from "@/lib/git";
import { formatLag, type PageLag } from "@/lib/wiki/freshness/lag";
import { basisFacts } from "@/lib/wiki/freshness/lag-trunk";
import { REPAIR_ACTIONS } from "@/lib/wiki/freshness/freshness-summary";
import { CHECKOUT_REMEDIES, remedyInstruction } from "@/lib/wiki/citations/placement-summary";
import type { WikiTarget } from "@/lib/wiki/runtime/target";
import { readWikiFreshness, type WikiFreshnessReading } from "@/lib/wiki/runtime/wiki-freshness";
import { booleanFlag, parseArgs } from "./args";
import { EXIT, type CliIo, type ExitCode } from "./io";
import { STATUS_SCHEMA_VERSION, type StatusReport } from "./status-schema";
import { resolveCliTarget, TARGET_FLAGS } from "./target";

export const STATUS_USAGE = `Usage: codewiki status [--json] [--source <dir>] [--wiki <dir>]

Report the wiki's freshness as /wiki/drift shows it: which Pages need
attention, Lag on the Trunk basis, and the clone facts that qualify both.
Reads only; never fetches, never writes.

  --json          print the full report as JSON (schemaVersion ${STATUS_SCHEMA_VERSION})
  --source <dir>  the code repository (default: CODEWIKI_TARGET, else the cwd)
  --wiki <dir>    the wiki dir (default: CODEWIKI_WIKI_DIR, else <source>/.codewiki)
`;

export async function statusCommand(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const args = parseArgs(argv, { ...TARGET_FLAGS, json: "boolean", help: "boolean" });
  if (booleanFlag(args, "help")) {
    io.stdout(STATUS_USAGE);
    return EXIT.ok;
  }
  const target = await resolveCliTarget(args, io);
  const report = await statusReport(target);
  io.stdout(booleanFlag(args, "json") ? `${JSON.stringify(report, null, 2)}\n` : statusText(report));
  return EXIT.ok;
}

/** The reading, as data: every field `codewiki status --json` prints. */
export async function statusReport(
  target: WikiTarget,
  opts: { git?: GitPort } = {},
): Promise<StatusReport> {
  const reading = await readWikiFreshness(target, opts.git ? { git: opts.git } : {});
  return {
    schemaVersion: STATUS_SCHEMA_VERSION,
    target: { source: target.cwd, wiki: target.wikiDir },
    sweepFailure: reading.sweepFailure,
    basis: await basisBlock(reading, opts.git ?? systemGit),
    summary: reading.summary,
    pages: reading.rows.map((row) => ({
      slug: row.slug,
      title: row.title || null,
      drift: row.state,
      citations: row.citations,
      staleRatio: row.verdict.staleRatio,
      lag: row.verdict.lag,
      headline: row.verdict.headline,
      recommended: row.verdict.recommended,
      alternates: [...row.verdict.alternates],
      humanOnly: [...row.verdict.humanOnly],
      remedy: row.verdict.remedy,
      wrongRepository: row.verdict.wrongRepository,
    })),
  };
}

export async function basisBlock(
  reading: WikiFreshnessReading,
  git: GitPort,
): Promise<StatusReport["basis"]> {
  const facts = reading.placement?.facts ?? null;
  const trunk = reading.trunk;
  // The comparison already carries the fetch time when the clone has both
  // trunks; with only a Tracking ref, ask git for it directly. Read, never
  // fetched (ADR-0040).
  const fetchedAt =
    trunk?.tracking?.fetchedAt ??
    (facts?.tracking ? await git.lastFetchAt(facts.cwd, facts.tracking.ref) : null);
  const codeRoot = facts?.codeRoot ?? { state: "n/a" as const };
  return {
    trunk: facts?.trunk ?? null,
    trunkDetected: facts?.trunkDetected ?? false,
    trunkBasis: trunk
      ? {
          ref: trunk.ref,
          tip: trunk.tip,
          label: trunk.label,
          tipAt: trunk.tipAt,
          unpushed: trunk.unpushed,
        }
      : null,
    failure: reading.basisFailure ?? reading.sweepFailure,
    head: facts?.head ?? null,
    tracking: facts?.tracking ?? null,
    local: facts?.local ?? null,
    comparison: trunk?.tracking
      ? { trackingOnly: trunk.tracking.trackingOnly, localOnly: trunk.tracking.localOnly }
      : null,
    lastFetchAt: fetchedAt === null ? null : new Date(fetchedAt).toISOString(),
    shallow: facts?.shallow ?? false,
    partialFilters: facts ? [...facts.partialFilters] : [],
    gitVersion: facts?.gitVersion
      ? `${facts.gitVersion.major}.${facts.gitVersion.minor}.${facts.gitVersion.patch}`
      : null,
    shape: !facts
      ? "undecided"
      : facts.shape.kind === "unknown"
        ? "undecided"
        : facts.shape.kind,
    codeRoot: {
      state: codeRoot.state,
      value:
        "value" in codeRoot
          ? codeRoot.value
          : codeRoot.state === "not-recorded"
            ? codeRoot.candidate
            : codeRoot.state === "invalid"
              ? codeRoot.raw
              : null,
    },
    identityError: reading.identityError,
    facts: trunk?.facts ?? (facts ? basisFacts(facts) : []),
  };
}

/** The same report for a terminal: the strip's figures, then each Page that needs a hand. */
export function statusText(report: StatusReport): string {
  const lines: string[] = [];
  const { basis, summary } = report;
  lines.push(`CodeWiki status: ${report.target.wiki}`);
  if (report.sweepFailure) {
    lines.push(`  ${report.sweepFailure}`);
    return lines.join("\n") + "\n";
  }
  if (basis.identityError) lines.push(`  ${basis.identityError}`);
  lines.push(
    `  Lag counted at ${basis.trunkBasis?.label ?? `(no basis: ${basis.failure ?? "unknown"})`}` +
      (basis.head ? ` · HEAD ${basis.head.slice(0, 12)}` : "") +
      ` · ${basis.shape}`,
  );
  for (const fact of basis.facts) lines.push(`  ${fact}`);
  const actions = REPAIR_ACTIONS.filter((action) => summary.byAction[action] > 0)
    .map((action) => `${summary.byAction[action]} ${action}`)
    .join(" · ");
  lines.push(
    `  Attention: ${summary.needAttention} of ${summary.citingPages} citing Pages` +
      (actions ? ` (${actions})` : ""),
  );
  if (summary.areas.citingPages > 0) {
    lines.push(
      `  Areas: ${summary.areas.needAttention} of ${summary.areas.citingPages} citing Area Pages, counted apart`,
    );
  }
  const { lag } = summary;
  lines.push(
    lag.known > 0
      ? `  Lag: p50 ${lag.p50} · p90 ${lag.p90} · max ${lag.max?.commits ?? 0} commits · ${lag.unknown} unknown`
      : `  Lag: ${lag.unknown} unknown`,
  );
  for (const remedy of CHECKOUT_REMEDIES) {
    const count = summary.byRemedy[remedy];
    if (count > 0) {
      lines.push(`  ${count} Page${count === 1 ? "" : "s"}: ${remedyInstruction(remedy, basis.trunk)}`);
    }
  }
  const attention = report.pages.filter((page) => page.recommended !== null);
  if (attention.length > 0) {
    lines.push("", "Pages that need attention:");
    for (const page of attention) {
      lines.push(`  ${page.recommended!.padEnd(11)} ${page.slug} (${page.drift}, ${formatLag(page.lag as PageLag)})`);
    }
  }
  return lines.join("\n") + "\n";
}

