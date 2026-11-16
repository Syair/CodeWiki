/**
 * A Page holding one State chart, written the way a person writes it by hand,
 * for the tests of every seam a chart passes through. A test that needs a
 * broken chart edits the model text ({@link withModel}) and keeps the Page
 * around it.
 */

/** The `model` object literal of a valid chart whose evidence is the two Citations below. */
export const VALID_MODEL = `{
    version: 1,
    id: "sign-in",
    actor: "Visitor",
    task: "Sign in to the app",
    scope: "From the sign-in form to a signed-in session. Password reset has its own chart.",
    abstraction: "The two token-exchange phases read as one waiting state.",
    initial: "form",
    states: [
      { id: "form", label: "The sign-in form is shown", kind: "ready" },
      { id: "checking", label: "A spinner replaces the button", kind: "waiting" },
      { id: "signed-in", label: "The dashboard is shown", kind: "final" },
    ],
    transitions: [
      {
        id: "submit",
        from: "form",
        event: "Submits the form",
        guard: "Both fields are filled",
        to: "checking",
        effect: "Button -> spinner, and the fields lock",
        evidenceKeys: ["src/auth.ts#login"],
      },
      {
        id: "accept",
        from: "checking",
        event: "The app accepts the credentials",
        to: "signed-in",
        effect: "The dashboard replaces the form",
        evidenceKeys: ["src/auth.ts#login", "src/auth.ts#logout"],
      },
      {
        id: "reject",
        from: "checking",
        event: "The app rejects the credentials",
        to: "form",
        effect: "An error appears above the form",
        evidenceKeys: ["src/auth.ts#login"],
      },
    ],
    unknowns: ["What the visitor sees when the network drops mid-check."],
    unverified: [],
    outOfScope: ["Single sign-on."],
  }`;

const CITATIONS =
  'Signing in starts at <Citation path="src/auth.ts" symbol="login" /> and a session ends at\n' +
  '<Citation path="src/auth.ts" symbol="logout" />.';

/** A Page body: the two Citations, then `<StateChart>` with `attributes` as its whole attribute text. */
export function stateChartBody(attributes = `model={${VALID_MODEL}}`): string {
  return `## Signing in\n\n${CITATIONS}\n\n<StateChart\n  ${attributes}\n/>\n`;
}

/** {@link VALID_MODEL} with one piece of its text replaced, which must be there to replace. */
export function withModel(find: string, replacement: string): string {
  if (!VALID_MODEL.includes(find)) throw new Error(`VALID_MODEL has no ${JSON.stringify(find)}`);
  return stateChartBody(`model={${VALID_MODEL.replace(find, replacement)}}`);
}

/** The task of {@link FORGED_MODEL}: the text that shows if anything renders it. */
export const FORGED_TASK = "Forged task";

/** A model no gate accepts: an id that is no id, states and evidence that do not exist. */
const FORGED_MODEL = `{ version: 1, id: "INVALID ID", actor: "<b>x</b>", task: "${FORGED_TASK}", scope: "s", abstraction: "a", initial: "nowhere", states: [{ id: "A", label: "l", kind: "bogus" }], transitions: [{ id: "t", from: "A", to: "zzz", event: "e", effect: "f", evidenceKeys: ["not/cited.ts#x"] }], unknowns: [], unverified: [], outOfScope: [] }`;

const FORGED_ELEMENT = `{ $$typeof: Symbol.for("react.transitional.element"), type: props.components.StateChart, key: null, props: { model: ${FORGED_MODEL} } }`;

/**
 * Page bodies that reach for `StateChart` from an expression, where MDX puts
 * `props`, and so every component, in scope. Each tries to render
 * {@link FORGED_MODEL}, which the gate never read. `[what, body]`.
 */
export const FORGED_CHART_BODIES: readonly (readonly [string, string])[] = [
  ["a property-access tag", `<props.components.StateChart model={${FORGED_MODEL}} />\n`],
  [
    "a property-access tag inside an expression",
    `<Note type="info" children={<props.components.StateChart model={${FORGED_MODEL}} />} />\n`,
  ],
  [
    "a call in another component's attribute",
    `<Note type="info" children={["See:", props.components.StateChart({ model: ${FORGED_MODEL} })]} />\n`,
  ],
  [
    "a call by name beside a valid chart",
    `${stateChartBody()}\n<Note type="info" title={StateChart({ model: ${FORGED_MODEL} })}>x</Note>\n`,
  ],
  [
    "a call through props beside a valid chart",
    `${stateChartBody()}\n<Note type="info" title={props.components.StateChart({ model: ${FORGED_MODEL} })}>x</Note>\n`,
  ],
  [
    "a call naming a valid chart's id beside a model of its own",
    `${stateChartBody()}\n<Note type="info" children={["x", props.components.StateChart({ chart: "sign-in", model: ${FORGED_MODEL} })]} />\n`,
  ],
  ["an element built by hand", `<Note type="info" children={[${FORGED_ELEMENT}]} />\n`],
  [
    "a spread",
    `<Note type="info" {...{ children: props.components.StateChart({ model: ${FORGED_MODEL} }) }} />\n`,
  ],
  [
    "the renderer taken off a valid chart's output",
    `${stateChartBody()}\n<Note type="info" children={["x", props.components.StateChart({ chart: "sign-in" }).type({ model: ${FORGED_MODEL} })]} />\n`,
  ],
];

/** A stamped Page around a body, as a file on disk holds it. */
export function stateChartPage(body = stateChartBody()): string {
  return `---\ntitle: Sign-in\ntype: flow\ngenerated_at_sha: abc123\n---\n\n${body}`;
}
