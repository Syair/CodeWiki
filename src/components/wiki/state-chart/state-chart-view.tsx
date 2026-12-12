import type { ReactNode } from "react";
import { ArrowLeft, FileText, LayoutGrid, Waypoints } from "lucide-react";
import { Mermaid } from "@/components/mdx/Mermaid";
import { EvidenceSource } from "@/components/wiki/evidence-source";
import { Link } from "@/components/wiki/project-link";
import { ScrollToTarget } from "@/components/wiki/scroll-to-target";
import { ChartUpdatePanel } from "./chart-update-panel";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import {
  STATE_CHART_DIAGRAM_LEGEND,
  STATE_CHART_MARK_LEGEND,
  stateChartDiagram,
} from "@/lib/wiki/page/state-chart-diagram";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import {
  featureMapWikiUrl,
  featureWikiUrl,
  pageWikiUrl,
  stateChartWikiUrl,
  type ChartFocus,
} from "@/lib/wiki/placement/reader-url";
import {
  isChartMark,
  type ChartEvidence,
  type ChartMark,
  type TransitionEvidenceStatus,
} from "@/lib/wiki/reader/chart-evidence";
import type { WikiPageRef } from "@/lib/wiki/reader/feature-view-model";
import { STATE_BADGE } from "@/components/wiki/vocab";

type State = StateChartModel["states"][number];

const EYEBROW = "text-[11px] font-semibold uppercase tracking-wider text-muted-foreground";
const SECTION = "mt-9 mb-2 text-lg font-semibold tracking-tight";
const BADGE =
  "rounded border border-border px-1.5 py-px align-middle text-[11px] font-medium text-muted-foreground";
const LINK =
  "font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";
const ID = "break-all rounded bg-muted px-1 py-px font-mono text-[12px]";
/** The row a URL points at. A left bar and a tint, and `aria-current` says it without colour. */
const FOCUSED = "bg-amber-100/70 shadow-[inset_3px_0_0_0_#d97706] dark:bg-amber-950/40";

/**
 * The DOM id of a state, stable across renders so a link can target it. No
 * other element of the view takes an id that starts `state-` or
 * `transition-`: a state may be named anything, `chart-states` included.
 */
export function stateDomId(stateId: string): string {
  return `state-${stateId}`;
}

/** The DOM id of a transition. */
export function transitionDomId(transitionId: string): string {
  return `transition-${transitionId}`;
}

/** A state's semantics as words, so they never rest on shape or colour. */
function stateBadges(state: State, initial: string): string[] {
  return [
    ...(state.id === initial ? ["Initial"] : []),
    ...(state.kind === "waiting" ? ["Waiting"] : []),
    ...(state.kind === "final" ? ["Final"] : []),
  ];
}

function Limits({ title, items }: { title: string; items: readonly string[] }) {
  return (
    <>
      <h3 className="mt-5 mb-1.5 text-sm font-semibold">{title}</h3>
      {items.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">None recorded.</p>
      )}
    </>
  );
}

const EVIDENCE_WORD: Record<TransitionEvidenceStatus, string> = {
  fresh: "Fresh",
  stale: "Stale",
  broken: "Broken",
  unknown: "Unknown",
  none: "No evidence",
};

/** How a transition's or a state's evidence reads, in a word. "No evidence" is never coloured as Fresh. */
function EvidenceWord({ status, className = "" }: { status: TransitionEvidenceStatus; className?: string }) {
  return (
    <span
      data-chart-evidence={status}
      className={`inline-block rounded px-1.5 py-px text-[11px] font-medium ${
        status === "none" ? "border border-dashed border-border text-muted-foreground" : STATE_BADGE[status]
      } ${className}`}
    >
      {EVIDENCE_WORD[status]}
    </span>
  );
}

const MARK_WORD: Record<ChartMark, string> = { stale: "Stale", broken: "Broken" };

/** How many marked transitions the notice names; the table marks every one. */
const NAMED_MARKS = 10;

/**
 * What the owner Page's verdict means for this chart: which transitions rest
 * on evidence it judges Stale or Broken, and the one step to its freshness
 * dialog. Nothing when the Page's evidence holds.
 */
function OwnerEvidenceNotice({
  evidence,
  transitionCount,
  freshnessHref,
  transitionHref,
  update,
}: {
  evidence: ChartEvidence | null;
  transitionCount: number;
  freshnessHref: string;
  transitionHref: (id: string) => string;
  /** The update a marked chart offers, through its owner Page. */
  update: ReactNode;
}) {
  if (!evidence) {
    return (
      <p
        role="note"
        data-chart-evidence-notice="unread"
        className="mt-6 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm"
      >
        The owner Page&apos;s freshness could not be read, so no transition is marked.{" "}
        <Link href={freshnessHref} className={LINK}>
          Open the owner Page&apos;s freshness
        </Link>
      </p>
    );
  }
  const { pageState, marked } = evidence;
  if (!isChartMark(pageState) && marked.length === 0) return null;
  return (
    <div
      role="note"
      data-chart-evidence-notice={pageState}
      className="mt-6 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm"
    >
      <p>
        {isChartMark(pageState) ? <>The owner Page reads {MARK_WORD[pageState]}. </> : null}
        {marked.length === 0 ? (
          <>None of this chart&apos;s transitions rests on the evidence that moved.</>
        ) : (
          <>
            {marked.length} of {transitionCount} transitions rest on evidence it judges Stale or Broken:{" "}
            {marked.slice(0, NAMED_MARKS).map((id, index) => (
              <span key={id}>
                {index > 0 && ", "}
                <Link href={transitionHref(id)} scroll={false} className={`font-mono text-[12px] ${LINK}`}>
                  {id}
                </Link>
              </span>
            ))}
            {marked.length > NAMED_MARKS
              ? `, and ${marked.length - NAMED_MARKS} more, each marked in the table below.`
              : "."}
          </>
        )}
      </p>
      <p className="mt-1.5">
        <Link href={freshnessHref} className={LINK}>
          Open the owner Page&apos;s freshness
        </Link>
      </p>
      {marked.length > 0 && update}
    </div>
  );
}

/** The ways out of a State chart: back to the Feature a reader came from, and to its owner Page. */
export function ChartWaysOut({
  owner,
  returnTo,
}: {
  owner: WikiPageRef | null;
  returnTo: Feature | null;
}) {
  return (
    <nav aria-label="Where this State chart belongs" className="mb-6 flex flex-wrap gap-x-5 gap-y-2 text-sm">
      {returnTo ? (
        <Link href={featureWikiUrl(returnTo)} className={`flex items-center gap-1.5 ${LINK}`}>
          <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
          Back to {returnTo.name}
        </Link>
      ) : (
        <Link href={featureMapWikiUrl()} className={`flex items-center gap-1.5 ${LINK}`}>
          <LayoutGrid className="size-3.5 shrink-0" aria-hidden />
          Feature map
        </Link>
      )}
      {owner && (
        <Link
          href={pageWikiUrl(owner, { returnTo: returnTo?.featureId })}
          className={`flex items-center gap-1.5 ${LINK}`}
        >
          <FileText className="size-3.5 shrink-0" aria-hidden />
          Owner Page: {owner.title}
        </Link>
      )}
    </nav>
  );
}

/**
 * One State chart at its own URL: a diagram, the states, the transition
 * table and what the chart leaves open, all derived from the one `model` its
 * owner Page holds. A Server Component; the only script is the diagram's
 * renderer and the scroll to the element the URL names.
 */
export function StateChartView({
  model,
  owner,
  focus,
  returnTo,
  features,
  evidence,
}: {
  model: StateChartModel;
  owner: WikiPageRef;
  /** The state or transition the URL names, whether or not the chart holds it. */
  focus: ChartFocus | null;
  /** The Feature the reader came from, when the URL carries one the map holds. */
  returnTo: Feature | null;
  /** Every Feature that links this chart, in the map's order. */
  features: readonly Feature[];
  /** The owner Page's verdict read onto the chart; null when it could not be read. */
  evidence: ChartEvidence | null;
}) {
  const labels = new Map(model.states.map((state) => [state.id, state.label]));
  const focusedState = focus?.kind === "state" && labels.has(focus.id) ? focus.id : null;
  const focusedTransition =
    focus?.kind === "transition" && model.transitions.some((t) => t.id === focus.id)
      ? focus.id
      : null;
  const focusFound = focusedState !== null || focusedTransition !== null;
  const returnId = returnTo?.featureId;
  /** A link to one state of this chart, keeping the way back the reader arrived with. */
  const stateHref = (id: string) =>
    stateChartWikiUrl(owner, model.id, { focus: { kind: "state", id }, returnTo: returnId });
  const transitionHref = (id: string) =>
    stateChartWikiUrl(owner, model.id, { focus: { kind: "transition", id }, returnTo: returnId });
  // The diagram and the lists read the same marks, so they cannot disagree.
  const marks =
    evidence && evidence.marked.length > 0
      ? {
          states: evidence.states,
          transitions: Object.fromEntries(
            evidence.marked.map((id) => [id, evidence.transitions[id]!.status as ChartMark]),
          ),
        }
      : null;

  return (
    <div
      role="region"
      aria-label="State chart"
      tabIndex={0}
      data-scroll-container
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto max-w-4xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
        <ChartWaysOut owner={owner} returnTo={returnTo} />

        <p className={`flex items-center gap-1.5 ${EYEBROW}`}>
          <Waypoints className="size-3.5" aria-hidden />
          State chart
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight sm:text-3xl">{model.task}</h1>
        <dl className="mt-4 grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[7rem_1fr]">
          <dt className="font-medium text-muted-foreground">Actor</dt>
          <dd>{model.actor}</dd>
          <dt className="font-medium text-muted-foreground">Scope</dt>
          <dd>{model.scope}</dd>
          <dt className="font-medium text-muted-foreground">Abstraction</dt>
          <dd>{model.abstraction}</dd>
        </dl>

        <OwnerEvidenceNotice
          evidence={evidence}
          transitionCount={model.transitions.length}
          freshnessHref={pageWikiUrl(owner, { returnTo: returnId, freshness: true })}
          transitionHref={transitionHref}
          update={<ChartUpdatePanel key={`${owner.id}:${model.id}`} pageId={owner.id} chartId={model.id} ownerTitle={owner.title} />}
        />

        {focus && !focusFound && (
          <p role="status" data-focus-missing className="mt-6 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm">
            This chart holds no {focus.kind} <code className={ID}>{focus.id}</code>. The link may
            be older than the chart: the whole chart is shown.
          </p>
        )}

        <h2 id="chart-section-diagram" className={SECTION}>
          Diagram
        </h2>
        {/* The drawing is a second view of the lists below, and they are its
            text alternative: the caption says so to a reader who cannot see it. */}
        <Mermaid
          chart={stateChartDiagram(model, focusFound ? focus : null, marks)}
          caption={`${model.states.length} states and ${model.transitions.length} transitions, drawn from the chart's model. The states and the transition table below say the same in text.`}
        />
        <ul className="-mt-3 space-y-0.5 text-xs text-muted-foreground">
          {[...STATE_CHART_DIAGRAM_LEGEND, ...(marks ? [STATE_CHART_MARK_LEGEND] : [])].map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>

        <h2 id="chart-section-states" className={SECTION}>
          States
        </h2>
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border text-sm">
          {model.states.map((state) => {
            const focused = state.id === focusedState;
            return (
              <li
                key={state.id}
                id={stateDomId(state.id)}
                tabIndex={-1}
                aria-current={focused ? "true" : undefined}
                className={`scroll-mt-6 px-3 py-2.5 outline-none sm:px-4 ${focused ? FOCUSED : ""}`}
              >
                <p>
                  {state.label}{" "}
                  {stateBadges(state, model.initial).map((badge) => (
                    <span key={badge} className={`ml-1 ${BADGE}`}>
                      {badge}
                    </span>
                  ))}
                  {evidence?.states[state.id] && (
                    <EvidenceWord status={evidence.states[state.id]!} className="ml-1 align-middle" />
                  )}
                </p>
                <p className="mt-1">
                  <Link href={stateHref(state.id)} scroll={false} className="font-mono text-[12px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                    {state.id}
                  </Link>
                </p>
              </li>
            );
          })}
        </ul>

        <h2 id="chart-section-transitions" className={SECTION}>
          Transitions
        </h2>
        {/* Focusable, so a keyboard can scroll the table where it is wider than the column. */}
        <div
          role="group"
          aria-labelledby="chart-section-transitions"
          tabIndex={0}
          className="overflow-x-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <table className="w-full min-w-[60rem] table-fixed border-collapse text-left text-[13px] [&_td]:px-3 [&_td]:py-2 [&_td]:align-top [&_th]:px-3 [&_th]:py-2">
            <caption className="sr-only">Transitions of {model.task}</caption>
            <thead className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="w-[11%]">From</th>
                <th scope="col" className="w-[16%]">Event</th>
                <th scope="col" className="w-[16%]">Guard</th>
                <th scope="col" className="w-[11%]">To</th>
                <th scope="col" className="w-[20%]">Visible effect</th>
                <th scope="col" className="w-[26%]">Evidence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {model.transitions.map((transition) => {
                const focused = transition.id === focusedTransition;
                return (
                  <tr
                    key={transition.id}
                    id={transitionDomId(transition.id)}
                    tabIndex={-1}
                    aria-current={focused ? "true" : undefined}
                    className={`scroll-mt-6 outline-none ${focused ? FOCUSED : ""}`}
                  >
                    <td>
                      <Link href={stateHref(transition.from)} scroll={false} className="font-mono text-[12px] underline decoration-border underline-offset-2 hover:decoration-foreground">
                        {transition.from}
                      </Link>
                    </td>
                    <td>
                      {transition.event}
                      <span className="mt-0.5 block font-mono text-[11px] text-muted-foreground">
                        {transition.id}
                      </span>
                    </td>
                    <td>
                      {transition.guard ?? <span className="text-muted-foreground">None</span>}
                    </td>
                    <td>
                      <Link href={stateHref(transition.to)} scroll={false} className="font-mono text-[12px] underline decoration-border underline-offset-2 hover:decoration-foreground">
                        {transition.to}
                      </Link>
                    </td>
                    <td>{transition.effect}</td>
                    <td>
                      {evidence && (
                        <EvidenceWord status={evidence.transitions[transition.id]!.status} className="mb-1" />
                      )}
                      {transition.evidenceKeys.map((key, index) => {
                        const judged = evidence?.transitions[transition.id]!.keys[index];
                        return (
                          <span key={index} className="block">
                            <EvidenceSource evidenceKey={key} className="text-[11px]" />
                            {judged?.status && isChartMark(judged.status) && (
                              <span className="block text-[11px] text-muted-foreground">
                                {MARK_WORD[judged.status]}: {judged.reason}
                              </span>
                            )}
                          </span>
                        );
                      })}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Each evidence key names a citation on the owner Page. Select one to open the code it names. How it
          reads is the owner Page&apos;s own verdict.
        </p>

        <h2 className={SECTION}>What the chart leaves open</h2>
        <Limits title="Unknowns" items={model.unknowns} />
        <Limits title="Not yet verified" items={model.unverified} />
        <Limits title="Out of scope" items={model.outOfScope} />

        <h2 className={SECTION}>Features that link this chart</h2>
        {features.length > 0 ? (
          <ul className="space-y-1.5 text-sm">
            {features.map((feature) => (
              <li key={feature.featureId}>
                <Link href={featureWikiUrl(feature)} className={LINK}>
                  {feature.name}
                </Link>
                <span className="block text-[13px] text-muted-foreground">{feature.userGoal}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            No Feature on the Feature map links this chart.
          </p>
        )}
      </div>
      {focusedState && <ScrollToTarget targetId={stateDomId(focusedState)} />}
      {focusedTransition && <ScrollToTarget targetId={transitionDomId(focusedTransition)} />}
    </div>
  );
}
