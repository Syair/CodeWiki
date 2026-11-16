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

/** A stamped Page around a body, as a file on disk holds it. */
export function stateChartPage(body = stateChartBody()): string {
  return `---\ntitle: Sign-in\ntype: flow\ngenerated_at_sha: abc123\n---\n\n${body}`;
}
