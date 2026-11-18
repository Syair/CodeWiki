import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { EvidenceSource } from "@/components/wiki/evidence-source";
import type { MdxProps } from "./props";

type State = StateChartModel["states"][number];

const EYEBROW = "text-[10px] font-semibold uppercase tracking-wider text-muted-foreground";
const SUBHEADING = "mt-4 mb-1.5 text-sm font-semibold text-foreground";
const BADGE =
  "ml-2 rounded border border-border px-1.5 py-px align-middle text-[11px] font-medium text-muted-foreground";

/** A state's semantics as words, so they never rest on colour or position. */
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
      <h4 className={SUBHEADING}>{title}</h4>
      {items.length > 0 ? (
        <ul className="my-0 text-sm">
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="my-0 text-sm text-muted-foreground">None recorded.</p>
      )}
    </>
  );
}

/**
 * A State chart read as text: its states, its transition table and what it
 * leaves open. Everything shown is derived from the one `model`. A Page
 * reaches this component only through its compile, which calls it with a
 * model the State chart gate read and with no other (`compile-core.tsx`), so
 * nothing is checked again here. It is called as a function there, so it
 * must stay a plain one: no hook, and no `"use client"`. The diagram is a
 * later view of the same model.
 */
export function StateChart({ model }: MdxProps<"StateChart">) {
  const headingId = `state-chart-${model.id}`;
  const labels = new Map(model.states.map((state) => [state.id, state.label]));
  const label = (id: string) => labels.get(id) ?? id;

  return (
    <section
      aria-labelledby={headingId}
      className="my-6 overflow-hidden rounded-lg border border-border"
    >
      <header className="border-b border-border bg-muted/40 px-4 py-3">
        <p className={`my-0 ${EYEBROW}`}>State chart</p>
        <h3
          id={headingId}
          className="mt-0.5 mb-0 text-base font-semibold tracking-tight text-foreground"
        >
          {model.task}
        </h3>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="font-medium text-muted-foreground">Actor</dt>
          <dd>{model.actor}</dd>
          <dt className="font-medium text-muted-foreground">Scope</dt>
          <dd>{model.scope}</dd>
          <dt className="font-medium text-muted-foreground">Abstraction</dt>
          <dd>{model.abstraction}</dd>
        </dl>
      </header>

      <div className="px-4 pb-4">
        <h4 className={SUBHEADING}>States</h4>
        <ul className="my-0 text-sm">
          {model.states.map((state) => (
            <li key={state.id}>
              {state.label}
              {stateBadges(state, model.initial).map((badge) => (
                <span key={badge} className={BADGE}>
                  {badge}
                </span>
              ))}
            </li>
          ))}
        </ul>

        <h4 id={`${headingId}-transitions`} className={SUBHEADING}>
          Transitions
        </h4>
        {/* Focusable, so a keyboard can scroll the table where it is wider than the column. */}
        <div
          role="group"
          aria-labelledby={`${headingId}-transitions`}
          tabIndex={0}
          className="overflow-x-auto"
        >
          <table className="my-0 min-w-[36rem] text-[13px] [&_td]:px-2 [&_th]:px-2">
            <caption className="sr-only">Transitions of {model.task}</caption>
            <thead>
              <tr>
                <th scope="col">From</th>
                <th scope="col">Event</th>
                <th scope="col">Guard</th>
                <th scope="col">To</th>
                <th scope="col">Visible effect</th>
                <th scope="col" className="w-[27%]">
                  Evidence
                </th>
              </tr>
            </thead>
            <tbody>
              {model.transitions.map((transition) => (
                <tr key={transition.id}>
                  <td>{label(transition.from)}</td>
                  <td>{transition.event}</td>
                  <td>
                    {transition.guard ?? <span className="text-muted-foreground">None</span>}
                  </td>
                  <td>{label(transition.to)}</td>
                  <td>{transition.effect}</td>
                  <td>
                    {transition.evidenceKeys.map((key, index) => (
                      <EvidenceSource key={index} evidenceKey={key} className="block w-fit text-[0.85em]" />
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <Limits title="Unknowns" items={model.unknowns} />
        <Limits title="Not yet verified" items={model.unverified} />
        <Limits title="Out of scope" items={model.outOfScope} />
      </div>
    </section>
  );
}
