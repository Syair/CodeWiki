"use client";

/**
 * The Workspace impact view's result (COD-309), drawn from a V1 summary and,
 * on demand, its V1 detail: exactly what an Agent receives from the same
 * routes. Direct changes and potential downstream candidates are kept apart
 * and grouped by member, each with its reason and evidence paths. Coverage is
 * read first: a partial or truncated scan with nothing found is never read as
 * "safe to change". All text comes from the API and is rendered as text.
 */

import { useEffect, useRef, type ReactNode } from "react";
import { ChevronRight, ExternalLink, Loader2, TriangleAlert, X } from "lucide-react";
import type {
  ImpactCoverage,
  ImpactEvidence,
  ImpactItem,
  ImpactLocation,
  ImpactMember,
  ImpactTarget,
  WorkspaceImpactDetail,
  WorkspaceImpactSummary,
} from "@/lib/wiki/workspace-impact/schema";
import type { ImpactMemberOption } from "@/lib/wiki/workspace-impact/request-form";
import { pageUrl } from "@/lib/wiki/page/page-url";
import { featureWikiUrl, inProject } from "@/lib/wiki/placement/reader-url";
import { workspaceAskCitationUrl } from "@/lib/wiki/workspace/workspace-url";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";

const WRAP = "[overflow-wrap:anywhere]";
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

type EvidencePointer = WorkspaceImpactSummary["evidence"][number];
type Kind = ImpactEvidence["kind"];

/** Each kind of evidence, in the reader's words. */
export const KIND_WORDS: Record<Kind, string> = {
  "file-change": "File changed",
  "file-seed": "File named before a change",
  "symbol-seed": "Symbol named before a change",
  "feature-seed": "Feature named before a change",
  "feature-reference": "A Feature cites it",
  "page-reference": "A Page cites it",
  "package-dependency": "Package dependency",
  "http-observation": "HTTP call",
  connection: "Workspace Connection",
  "hand-over": "Hand-over between Features",
};

const FRESHNESS_WORDS: Record<ImpactEvidence["freshness"], string> = {
  observed: "observed now",
  fresh: "citation fresh",
  stale: "citation stale",
  broken: "citation broken",
  unknown: "freshness unknown",
  uncaptured: "never captured",
  gap: "not checked (gap)",
  none: "no citation",
};

const REVIEW_WORDS: Record<ImpactEvidence["review"], string | null> = {
  approved: "approved by a person",
  unverified: "not verified by a person",
  derived: "derived from code",
  none: null,
};

const STATUS_WORDS: Record<ImpactCoverage["status"], string> = {
  searched: "Searched",
  "searched-without-matches": "Searched, no matches",
  unavailable: "Unavailable",
  unsupported: "Unsupported",
  "not-scanned": "Not scanned",
  truncated: "Truncated by a limit",
};

/** Coverage statuses that leave part of the Workspace unread or unanswered. */
const PARTIAL: ReadonlySet<ImpactCoverage["status"]> = new Set(["unavailable", "unsupported", "not-scanned", "truncated"]);

/** Whether a summary leaves anything unread: then no absence of results is a finding. */
export function isPartial(summary: WorkspaceImpactSummary): boolean {
  return (
    summary.context === null ||
    summary.omittedItems > 0 ||
    summary.coverage.some(({ status }) => PARTIAL.has(status)) ||
    summary.members.some(({ checkout }) => checkout !== "resolved")
  );
}

const short = (sha: string | null) => (sha ? sha.slice(0, 12) : "unknown");

/**
 * Where a target's own wiki location opens: through the Workspace's link
 * step, for the exact checkout the analysis read. The token is the one the
 * analysis issued for that member (`checkoutToken`, from the source and wiki
 * directories it pinned), never one the screen read itself; a member the
 * summary did not read as one resolved checkout under that Project id, or
 * issued no token for, gets no link. The roster gives only the member's id
 * for the link step.
 */
function targetHref(
  workspaceId: string,
  target: ImpactTarget,
  member: ImpactMemberOption | undefined,
  analysed: ImpactMember | undefined,
  featureName: string | undefined,
): string | null {
  const link = member?.link;
  if (!link || target.projectId !== link.projectId) return null;
  if (!analysed || analysed.checkout !== "resolved" || analysed.projectId !== link.projectId || !analysed.checkoutToken) {
    return null;
  }
  const projectId = link.projectId as ProjectId;
  let url: string | null = null;
  if (target.kind === "feature" && target.featureId && featureName !== undefined) {
    url = inProject(projectId, featureWikiUrl({ featureId: target.featureId as FeatureId, name: featureName }));
  } else if (target.kind === "page" && target.pageId && target.page) {
    url = inProject(projectId, pageUrl({ id: target.pageId, title: target.page, slug: target.page }));
  }
  if (!url) return null;
  return workspaceAskCitationUrl(
    workspaceId,
    { memberId: link.memberId, projectId: link.projectId, url, checkout: analysed.checkoutToken },
    "impact",
  );
}

export type ResultContext = {
  workspaceId: string;
  /** The members as the analysis was asked under them: their links' tokens are that run's, never a later roster's. */
  members: ReadonlyMap<string, ImpactMemberOption>;
  /** The members as the summary read them. */
  analysed: ReadonlyMap<string, ImpactMember>;
  memberName: (id: string) => string;
};

function featureNameOf(ctx: ResultContext, target: ImpactTarget): string | undefined {
  if (target.kind !== "feature" || !target.featureId) return undefined;
  return ctx.members.get(target.memberId)?.features.find(({ featureId }) => featureId === target.featureId)?.name;
}

/** A target's name, its link where its exact checkout can be opened, and why not otherwise. */
function TargetLabel({ ctx, target, deleted }: { ctx: ResultContext; target: ImpactTarget; deleted: boolean }) {
  const member = ctx.members.get(target.memberId);
  const featureName = featureNameOf(ctx, target);
  const href = targetHref(ctx.workspaceId, target, member, ctx.analysed.get(target.memberId), featureName);
  let text: string;
  let note: string | null = null;
  switch (target.kind) {
    case "member":
      text = `${ctx.memberName(target.memberId)} (the whole project)`;
      break;
    case "feature":
      text = featureName ? `Feature “${featureName}”` : `Feature ${target.featureId ?? ""}`;
      if (featureName === undefined) note = "not in the project's current Feature map";
      break;
    case "page":
      text = `Page ${target.page ?? ""}`;
      if (!target.pageId) note = "unresolved: the Page has no id";
      break;
    case "symbol":
      text = `${target.path ?? ""} # ${target.symbol ?? ""}`;
      break;
    case "file":
      text = target.path ?? "";
      break;
  }
  if (deleted) note = note ? `${note}; deleted in this change` : "deleted in this change";
  return (
    <span className={`min-w-0 ${WRAP}`}>
      {href ? (
        <a href={href} className={`inline-flex items-baseline gap-1 font-medium text-primary underline-offset-2 hover:underline ${FOCUS}`}>
          <span className={WRAP}>{text}</span>
          <ExternalLink className="size-3 shrink-0 self-center" aria-hidden="true" />
        </a>
      ) : (
        <span className={`font-medium ${target.kind === "file" || target.kind === "symbol" ? "font-mono text-xs" : ""}`}>{text}</span>
      )}
      {note && <span className="ml-1 text-xs text-amber-800 dark:text-amber-300">({note})</span>}
    </span>
  );
}

function LocationLine({ location, ctx }: { location: ImpactLocation; ctx: ResultContext }) {
  return (
    <li className={`font-mono text-[11px] ${WRAP}`}>
      {location.path}
      {location.symbol && ` # ${location.symbol}`}
      {location.lines && ` : ${location.lines[0]}–${location.lines[1]}`}
      <span className="font-sans text-muted-foreground">
        {" "}
        — {ctx.memberName(location.memberId)}, {location.basis === "current" ? "working files" : `${location.basis} commit`}{" "}
        {short(location.commit)}
      </span>
    </li>
  );
}

function Pointer({ pointer, ctx }: { pointer: EvidencePointer; ctx: ResultContext }) {
  const review = REVIEW_WORDS[pointer.review];
  return (
    <span className={WRAP}>
      <span className="font-medium">{KIND_WORDS[pointer.kind]}</span>
      {pointer.from && pointer.from.memberId !== pointer.to.memberId ? (
        <>
          {" "}
          from {ctx.memberName(pointer.from.memberId)} to {ctx.memberName(pointer.to.memberId)}
        </>
      ) : (
        <> in {ctx.memberName(pointer.to.memberId)}</>
      )}
      <span className="text-muted-foreground">
        {" "}
        ({FRESHNESS_WORDS[pointer.freshness]}
        {review && `, ${review}`}
        {pointer.referenceMatch && `, matched by ${pointer.referenceMatch}`}
        {pointer.effect === "review-only" && ", review only: it does not carry the impact further"})
      </span>
    </span>
  );
}

function EvidenceRecord({ evidence, ctx }: { evidence: ImpactEvidence; ctx: ResultContext }) {
  return (
    <li className="space-y-1 rounded-md border border-border px-2.5 py-2" data-impact-evidence={evidence.kind}>
      <p className="text-xs">
        <Pointer pointer={evidence} ctx={ctx} />
      </p>
      {evidence.change && (
        <p className={`text-xs ${WRAP} ${evidence.change.status === "deleted" ? "font-medium text-amber-800 dark:text-amber-300" : ""}`}>
          {evidence.change.status === "renamed" || evidence.change.status === "copied"
            ? `${evidence.change.status} from ${evidence.change.oldPath} to ${evidence.change.path}`
            : `${evidence.change.status}: ${evidence.change.path}`}
        </p>
      )}
      {evidence.symbols && (
        <p className={`text-xs ${WRAP}`}>
          {(["added", "changed", "removed"] as const)
            .filter((key) => evidence.symbols![key].length > 0)
            .map((key) => `${key}: ${evidence.symbols![key].join(", ")}`)
            .join(" · ") || "No declaration changed."}
        </p>
      )}
      {evidence.http && (
        <p className="text-xs">
          {evidence.http.method} call; route match {evidence.http.routeMatch}; service {evidence.http.serviceResolution}
        </p>
      )}
      {evidence.package && (
        <p className={`text-xs ${WRAP}`}>
          Package {evidence.package.name} in {evidence.package.field}
        </p>
      )}
      {evidence.connection && (
        <p className={`text-xs ${WRAP}`}>
          Connection {evidence.connection.verb} ({evidence.connection.id})
        </p>
      )}
      {evidence.capture && (
        <p className={`text-xs ${WRAP}`}>
          Captured at {evidence.capture.commit}
          {evidence.capture.clean ? "" : " with uncommitted changes"}
        </p>
      )}
      {evidence.locations.length > 0 && (
        <div>
          <p className="text-[11px] text-muted-foreground">Read at</p>
          <ul className="ml-3 list-disc">
            {evidence.locations.map((location, i) => (
              <LocationLine key={i} location={location} ctx={ctx} />
            ))}
          </ul>
        </div>
      )}
      {evidence.tests.length > 0 && (
        <div>
          <p className="text-[11px] text-muted-foreground">Tests observed beside it</p>
          <ul className="ml-3 list-disc">
            {evidence.tests.map((location, i) => (
              <LocationLine key={i} location={location} ctx={ctx} />
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

export type DetailState =
  | { status: "loading" }
  | { status: "done"; detail: WorkspaceImpactDetail }
  | { status: "failed"; error: string };

/**
 * One item's evidence, as detail returned it. Opening it moves focus to its
 * heading; closing returns focus to the button that opened it, or to the
 * result's heading when that button is gone.
 */
function ItemDetail({
  item,
  state,
  ctx,
  headingId,
  onClose,
}: {
  item: ImpactItem;
  state: DetailState;
  ctx: ResultContext;
  headingId: string;
  onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const settled = state.status !== "loading";
  useEffect(() => {
    if (settled) heading.current?.focus();
  }, [settled]);
  return (
    <section aria-labelledby={headingId} className="mt-2 rounded-lg border border-border bg-muted/20 p-2.5" data-impact-detail>
      <div className="flex items-start gap-2">
        <h4 id={headingId} ref={heading} tabIndex={-1} className="min-w-0 flex-1 text-xs font-semibold outline-none">
          Evidence detail
        </h4>
        <button type="button" onClick={onClose} aria-label="Close evidence detail" className={`rounded p-0.5 hover:bg-muted ${FOCUS}`}>
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {state.status === "loading" ? (
        <p role="status" className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          Reading this item&rsquo;s evidence…
        </p>
      ) : state.status === "failed" ? (
        <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-400">
          {state.error}
        </p>
      ) : (
        <DetailBody item={item} detail={state.detail} ctx={ctx} />
      )}
    </section>
  );
}

function DetailBody({ item, detail, ctx }: { item: ImpactItem; detail: WorkspaceImpactDetail; ctx: ResultContext }) {
  const byId = new Map(detail.evidence.map((evidence) => [evidence.id, evidence]));
  const paths = detail.paths.filter(({ itemId }) => itemId === item.id);
  return (
    <div className="mt-1.5 space-y-2">
      {paths.map((path, i) => (
        <div key={i}>
          <p className="text-[11px] text-muted-foreground">
            Path {i + 1} of {paths.length}
          </p>
          <ol className="mt-1 space-y-1.5">
            {path.evidenceIds.map((id) => {
              const evidence = byId.get(id);
              return evidence ? (
                <EvidenceRecord key={id} evidence={evidence} ctx={ctx} />
              ) : (
                <li key={id} className="text-xs text-muted-foreground">
                  One step&rsquo;s record was left out by the detail limit.
                </li>
              );
            })}
          </ol>
        </div>
      ))}
      {(detail.omittedEvidence > 0 || detail.omittedPaths > 0) && (
        <p className="text-xs text-amber-800 dark:text-amber-300">
          Left out by the detail limit: {detail.omittedEvidence} evidence record{detail.omittedEvidence === 1 ? "" : "s"},{" "}
          {detail.omittedPaths} path{detail.omittedPaths === 1 ? "" : "s"}.
        </p>
      )}
      {detail.coverage.length > 0 && <CoverageList entries={detail.coverage} ctx={ctx} />}
    </div>
  );
}

function ItemRow({
  item,
  pointers,
  ctx,
  deleted,
  detail,
  onExpand,
  onClose,
  expandDisabled,
}: {
  item: ImpactItem;
  pointers: ReadonlyMap<string, EvidencePointer>;
  ctx: ResultContext;
  deleted: boolean;
  detail: DetailState | null;
  onExpand: (opener: HTMLElement) => void;
  onClose: () => void;
  expandDisabled: boolean;
}) {
  const id = item.id.slice(3, 15);
  return (
    <li className="rounded-lg border border-border px-3 py-2" data-impact-item={item.reach}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <TargetLabel ctx={ctx} target={item.target} deleted={deleted} />
        <span className="text-xs text-muted-foreground">{KIND_WORDS[item.reason]}</span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {item.paths.length} evidence path{item.paths.length === 1 ? "" : "s"}
        {item.omittedPaths > 0 && `, ${item.omittedPaths} more left out by the summary limit`}
      </p>
      <ol className="mt-1 space-y-0.5 text-xs">
        {item.paths.slice(0, 3).map((path, i) => (
          <li key={i} className={WRAP}>
            {path.map((evidenceId, step) => {
              const pointer = pointers.get(evidenceId);
              return (
                <span key={evidenceId}>
                  {step > 0 && <span aria-hidden="true"> → </span>}
                  {pointer ? <Pointer pointer={pointer} ctx={ctx} /> : <span className="text-muted-foreground">a step left out of the summary</span>}
                </span>
              );
            })}
          </li>
        ))}
      </ol>
      {item.suggestedReads.length > 0 && (
        <div className="mt-1.5">
          <p className="text-[11px] text-muted-foreground">Code to read</p>
          <ul className="ml-3 list-disc">
            {item.suggestedReads.map((location, i) => (
              <LocationLine key={i} location={location} ctx={ctx} />
            ))}
          </ul>
        </div>
      )}
      {/* Only tests the analysis actually observed: no test is suggested from a name alone. */}
      {item.suggestedTests.length > 0 && (
        <div className="mt-1.5" data-impact-tests>
          <p className="text-[11px] text-muted-foreground">Related tests (observed in the returned evidence)</p>
          <ul className="ml-3 list-disc">
            {item.suggestedTests.map((location, i) => (
              <LocationLine key={i} location={location} ctx={ctx} />
            ))}
          </ul>
        </div>
      )}
      <button
        type="button"
        aria-expanded={detail !== null}
        aria-controls={detail ? `impact-detail-${id}` : undefined}
        disabled={expandDisabled && detail === null}
        onClick={(e) => (detail ? onClose() : onExpand(e.currentTarget))}
        className={`mt-1.5 inline-flex items-center gap-1 rounded text-xs font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:text-muted-foreground disabled:no-underline ${FOCUS}`}
      >
        <ChevronRight className={`size-3 transition-transform motion-reduce:transition-none ${detail ? "rotate-90" : ""}`} aria-hidden="true" />
        {detail ? "Hide evidence" : "Show evidence"}
      </button>
      {detail && (
        <div id={`impact-detail-${id}`}>
          <ItemDetail item={item} state={detail} ctx={ctx} headingId={`impact-detail-title-${id}`} onClose={onClose} />
        </div>
      )}
    </li>
  );
}

function CoverageList({ entries, ctx }: { entries: readonly ImpactCoverage[]; ctx: ResultContext }) {
  const statuses = [...new Set(entries.map(({ status }) => status))];
  return (
    <dl className="space-y-1.5 text-xs" data-impact-coverage>
      {statuses.map((status) => (
        <div key={status}>
          <dt className={PARTIAL.has(status) ? "font-medium text-amber-800 dark:text-amber-300" : "text-muted-foreground"}>
            {STATUS_WORDS[status]}
          </dt>
          <dd>
            <ul className="ml-3 list-disc">
              {entries
                .filter((entry) => entry.status === status)
                .map((entry, i) => (
                  <li key={i} className={WRAP}>
                    {entry.stage}: {entry.code}
                    {entry.memberId && ` — ${ctx.memberName(entry.memberId)}`}
                    {entry.path && <span className="font-mono"> {entry.path}</span>}
                    {entry.count !== undefined && ` (${entry.count})`}
                  </li>
                ))}
            </ul>
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return (
    <section aria-labelledby={id} className="mt-5">
      <h3 id={id} className="text-sm font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

/**
 * The verdict line: how many candidates, and what the scan left out. With
 * nothing found it says what that means; it never says a change is safe.
 */
export function ImpactVerdict({ summary }: { summary: WorkspaceImpactSummary }) {
  const partial = isPartial(summary);
  const direct = summary.items.filter(({ reach }) => reach === "direct").length;
  const downstream = summary.items.length - direct;
  const text =
    summary.items.length === 0
      ? partial
        ? "Nothing was found in what was scanned, but the scan was partial: this is not a finding that the change is safe. Read the coverage below and check what was not scanned."
        : "No potential impact was found by the readers that ran. That is not proof the change is safe: V1 reads only some kinds of dependency (see its limits below)."
      : `${summary.items.length} potential impact${summary.items.length === 1 ? "" : "s"}: ${direct} direct, ${downstream} downstream.${
          partial ? " The scan was partial: more may be affected than is listed." : ""
        }`;
  return (
    <p
      role="status"
      data-impact-verdict={partial ? "partial" : "complete"}
      className={`mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${
        partial ? "border-amber-500/40 bg-amber-500/5 text-amber-900 dark:text-amber-200" : "border-border bg-muted/30"
      }`}
    >
      {partial && <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
      <span className={WRAP}>{text}</span>
    </p>
  );
}

export function ImpactSummaryView({
  summary,
  ctx,
  details,
  expandDisabled,
  onExpand,
  onClose,
}: {
  summary: WorkspaceImpactSummary;
  ctx: ResultContext;
  details: ReadonlyMap<string, DetailState>;
  /** Detail cannot be read for this summary (no context, or it went stale). */
  expandDisabled: boolean;
  onExpand: (item: ImpactItem, opener: HTMLElement) => void;
  onClose: (item: ImpactItem) => void;
}) {
  const pointers = new Map(summary.evidence.map((pointer) => [pointer.id, pointer]));
  // A summary pointer carries no change status: a deletion is named once detail has read it.
  const deletedPaths = new Set(
    [...details.values()].flatMap((state) =>
      state.status === "done"
        ? state.detail.evidence.flatMap(({ change, to }) =>
            change?.status === "deleted" ? [`${to.memberId}:${change.path}`] : [],
          )
        : [],
    ),
  );
  const groups = (reach: ImpactItem["reach"]) => {
    const byMember = new Map<string, ImpactItem[]>();
    for (const item of summary.items.filter((candidate) => candidate.reach === reach)) {
      byMember.set(item.target.memberId, [...(byMember.get(item.target.memberId) ?? []), item]);
    }
    return [...byMember.entries()];
  };
  const missing = summary.members.filter(({ checkout }) => checkout !== "resolved");
  const renderGroups = (reach: ImpactItem["reach"], empty: string) => {
    const entries = groups(reach);
    if (entries.length === 0) return <p className="mt-1 text-xs text-muted-foreground">{empty}</p>;
    return entries.map(([memberId, items]) => (
      <section key={memberId} aria-label={`${reach === "direct" ? "Direct changes" : "Downstream"} in ${ctx.memberName(memberId)}`} className="mt-2">
        <h4 className={`text-xs font-semibold ${WRAP}`}>{ctx.memberName(memberId)}</h4>
        <ul className="mt-1 space-y-2">
          {items.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              pointers={pointers}
              ctx={ctx}
              deleted={item.target.path !== undefined && deletedPaths.has(`${item.target.memberId}:${item.target.path}`)}
              detail={details.get(item.id) ?? null}
              expandDisabled={expandDisabled}
              onExpand={(opener) => onExpand(item, opener)}
              onClose={() => onClose(item)}
            />
          ))}
        </ul>
      </section>
    ));
  };
  return (
    <div data-impact-summary>
      <ImpactVerdict summary={summary} />
      {missing.length > 0 && (
        <p className={`mt-2 text-xs text-amber-800 dark:text-amber-300 ${WRAP}`} data-impact-missing>
          Not read: {missing.map((member) => `${ctx.memberName(member.id)} (checkout ${member.checkout})`).join(", ")}.
        </p>
      )}
      <Section id="impact-direct" title="Direct changes">
        {renderGroups("direct", "No direct change was matched to a wiki or map location.")}
      </Section>
      <Section id="impact-downstream" title="Potential downstream impacts">
        {renderGroups("expanded", "No other project or Feature was reached from the direct changes.")}
      </Section>
      {summary.omittedItems > 0 && (
        <p className="mt-2 text-xs text-amber-800 dark:text-amber-300">
          {summary.omittedItems} more candidate{summary.omittedItems === 1 ? "" : "s"} left out by the summary limit.
        </p>
      )}
      <Section id="impact-coverage" title="Coverage, revisions and limits">
        <ul className="mt-1 space-y-1 text-xs" data-impact-members>
          {summary.members.map((member) => (
            <li key={member.id} className={WRAP}>
              <span className="font-medium">{ctx.memberName(member.id)}</span>:{" "}
              {member.checkout === "resolved" ? "read" : `not read (checkout ${member.checkout})`}, commit{" "}
              <span className="font-mono">{short(member.revision.commit)}</span>
              {member.revision.dirty === true && ", with uncommitted changes"}
              {member.revision.dirty === null && ", uncommitted state unknown"}
              {member.mapRevision ? ", Feature map read" : ", no Feature map read"}
            </li>
          ))}
        </ul>
        <div className="mt-2">
          {summary.coverage.length > 0 ? (
            <CoverageList entries={summary.coverage} ctx={ctx} />
          ) : (
            <p className="text-xs text-muted-foreground">No coverage gap was reported.</p>
          )}
        </div>
      </Section>
    </div>
  );
}
