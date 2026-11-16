import {
  AUTHORABLE_COMPONENT_NAMES,
  READABLE_COMPONENT_NAMES,
} from "./component-vocabulary";
import { scannableBody } from "./body-view";

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

const READABLE = new Set<string>(READABLE_COMPONENT_NAMES);
const AUTHORABLE = new Set<string>(AUTHORABLE_COMPONENT_NAMES);

/**
 * The PascalCase JSX tag names in the body's prose.
 *
 * Implementation note: this is regex-based scanning, not AST parsing. False
 * positives could happen inside JSX expressions containing string literals
 * that look like tags; we accept that — the prose view hides fences, inline
 * code and template literals, which covers the common cases, and the cost of
 * a false positive is a single validation retry, not a wrong page.
 */
function componentNames(source: string): string[] {
  const found = new Set<string>();
  for (const match of scannableBody(source).matchAll(/<([A-Z][A-Za-z0-9]*)\b/g)) {
    found.add(match[1]);
  }
  return [...found];
}

function verdict(errors: string[]): ValidationResult {
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/**
 * Verify every component in the body is one a Page may hold. This is the
 * vocabulary half of the renderability gate, for a Page being read as much as
 * for one being written.
 *
 * The error lists the authorable names only: an Agent retries on it, and must
 * not learn a render-only component from the refusal of another.
 */
export function validateComponents(source: string): ValidationResult {
  return verdict(
    componentNames(source)
      .filter((name) => !READABLE.has(name))
      .map(
        (name) =>
          `Disallowed component "<${name}>". Allowed: ${AUTHORABLE_COMPONENT_NAMES.join(", ")}.`,
      ),
  );
}

/** What a writer is told when its Page holds the render-only component `name`. */
export function renderOnlyRefusal(name: string): string {
  return `"<${name}>" is a render-only component: CodeWiki reads and renders it in a Page written by hand, and no write path accepts it yet. Leave it out.`;
}

/**
 * Name each render-only component the body's text shows: one a Page on disk
 * may hold, written by hand, that no writer may produce yet.
 *
 * An early answer for a writer, and never the rule: text can hide a tag from
 * this scan (a pair of backticks inside attribute strings masks what sits
 * between them). Publication decides from the MDX tree the compile parsed
 * (`AcceptanceRules.renderOnly`).
 */
export function validateAuthorableComponents(source: string): ValidationResult {
  return verdict(
    componentNames(source)
      .filter((name) => READABLE.has(name) && !AUTHORABLE.has(name))
      .map(renderOnlyRefusal),
  );
}
