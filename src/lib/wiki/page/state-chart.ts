/**
 * The State chart model (CONTEXT.md, "State chart"): one task as a user sees
 * it, written by hand as static data in a Page body,
 * `<StateChart model={{ … }} />`. The diagram, the transition table and the
 * search text all derive from this one value, so it holds only what was
 * observed and cited: something nobody has verified goes in `unverified`, and
 * never becomes a transition.
 *
 * Nothing runs a chart. A guard is a sentence, and there are no parallel
 * regions and no history.
 */

import { z } from "zod";
import { hasStateChartIdFormat } from "./id-format";

/**
 * The model version this build reads. A chart of another version is refused
 * whole: reading the fields a newer shape happens to share would render a
 * chart its author did not write.
 */
export const STATE_CHART_VERSION = 1;

/**
 * What the user can do in a state: act (`ready`), only wait for the app
 * (`waiting`), or nothing more because the task is over (`final`).
 */
const STATE_KINDS = ["ready", "waiting", "final"] as const;

/**
 * A chart, state or transition id. Lowercase words joined by hyphens, so one
 * can sit in a URL or a DOM id unescaped when a link targets a single state.
 */
const id = z
  .string()
  .refine(
    hasStateChartIdFormat,
    'must be a lowercase id such as "awaiting-review": letters and digits, joined by single hyphens.',
  );

/**
 * Reference derivation reads `<Citation>` tags out of the body as text, so a
 * tag spelled inside a chart string would count as a Reference no reader can
 * see, and the chart could cite it as its own evidence.
 */
const TAG_LIKE = /<[A-Za-z/]/;

const text = z
  .string()
  .refine((value) => value.trim().length > 0, "must not be empty.")
  .refine(
    (value) => !TAG_LIKE.test(value),
    "must be plain text, not a tag. Cite code with a <Citation> in the Page body and name its key in evidenceKeys.",
  );

const StateSchema = z.strictObject({
  id,
  /** What the user observes while the task is in this state. */
  label: text,
  kind: z.enum(STATE_KINDS),
});

const TransitionSchema = z.strictObject({
  id,
  from: id,
  /** What the user does, or what happens, that leaves `from`. */
  event: text,
  /** The condition under which the event takes this transition; absent when it always does. */
  guard: text.optional(),
  to: id,
  /** What the user sees change. */
  effect: text,
  /**
   * The owner Page's Reference keys that show this transition. At least one:
   * a transition with no evidence is a question, and belongs in `unverified`.
   */
  evidenceKeys: z
    .array(z.string())
    .nonempty("needs at least one evidence key; a transition nobody verified belongs in `unverified`."),
});

const StateChartSchema = z.strictObject({
  version: z.literal(STATE_CHART_VERSION),
  /** The chart id. With the owner Page's id it identifies the chart. */
  id,
  actor: text,
  /** The task the actor carries out, or the object whose states the actor follows. */
  task: text,
  /** Where the chart starts and stops, and what it leaves to another chart. */
  scope: text,
  /** How the app's internal phases were folded into these states. */
  abstraction: text,
  /** The id of the state the task starts in. One field, so a chart cannot have two or none. */
  initial: id,
  states: z.array(StateSchema).nonempty("needs at least one state."),
  transitions: z.array(TransitionSchema).nonempty("needs at least one transition."),
  /** Behaviour the author knows exists and could not determine. */
  unknowns: z.array(text),
  /** Questions about the task that no evidence settles yet. */
  unverified: z.array(text),
  /** Events that do happen and that the chart leaves out on purpose. */
  outOfScope: z.array(text),
});

export type StateChartModel = z.infer<typeof StateChartSchema>;

type StateChartRead =
  | { ok: true; model: StateChartModel }
  | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathLabel(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "model";
  return path
    .map((part, index) =>
      typeof part === "number" ? `[${part}]` : `${index > 0 ? "." : ""}${String(part)}`,
    )
    .join("");
}

function duplicateErrors(kind: string, ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of ids) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated].map((value) => `${kind} id "${value}" is used more than once.`);
}

/**
 * The rules a shape cannot carry: ids are unique, every endpoint is a
 * declared state, nothing leaves a final state, and all evidence is the
 * Page's. An unreachable state or a dead end is not refused: it may be exactly
 * what the author observed, and a rule against it would invite an invented
 * transition.
 */
function ruleErrors(model: StateChartModel, referenceKeys: ReadonlySet<string>): string[] {
  const errors = [
    ...duplicateErrors("state", model.states.map((state) => state.id)),
    ...duplicateErrors("transition", model.transitions.map((transition) => transition.id)),
  ];
  const states = new Map(model.states.map((state) => [state.id, state]));
  if (!states.has(model.initial)) {
    errors.push(`initial: no state has the id "${model.initial}".`);
  }
  const cited =
    referenceKeys.size > 0
      ? `This Page cites: ${[...referenceKeys].join(", ")}.`
      : "This Page has no <Citation>.";
  model.transitions.forEach((transition, index) => {
    const at = `transitions[${index}]`;
    for (const end of ["from", "to"] as const) {
      if (!states.has(transition[end])) {
        errors.push(`${at}.${end}: no state has the id "${transition[end]}".`);
      }
    }
    if (states.get(transition.from)?.kind === "final") {
      errors.push(`${at}.from: "${transition.from}" is a final state, so no transition leaves it.`);
    }
    for (const key of transition.evidenceKeys) {
      if (!referenceKeys.has(key)) {
        errors.push(
          `${at}.evidenceKeys: "${key}" is not the key of a visible <Citation> on this Page. ${cited}`,
        );
      }
    }
  });
  return errors;
}

/**
 * Read static data as a State chart of the owner Page whose Reference keys
 * are `referenceKeys`. The version is judged before the shape, so a chart
 * from a newer CodeWiki reports its version and not every field that moved.
 */
export function readStateChart(
  data: unknown,
  referenceKeys: ReadonlySet<string>,
): StateChartRead {
  if (isRecord(data) && data.version !== STATE_CHART_VERSION) {
    const found =
      data.version === undefined ? "no version" : `version ${JSON.stringify(data.version)}`;
    return {
      ok: false,
      errors: [`version: this CodeWiki reads State chart version ${STATE_CHART_VERSION}, and the chart has ${found}.`],
    };
  }
  const parsed = StateChartSchema.safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => `${pathLabel(issue.path)}: ${issue.message}`),
    };
  }
  const errors = ruleErrors(parsed.data, referenceKeys);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, model: parsed.data };
}
