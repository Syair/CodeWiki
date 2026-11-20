import { COMPONENT_NAMES } from "./component-vocabulary";
import { scannableBody } from "./body-view";

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

const VOCABULARY = new Set<string>(COMPONENT_NAMES);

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
 */
export function validateComponents(source: string): ValidationResult {
  return verdict(
    componentNames(source)
      .filter((name) => !VOCABULARY.has(name))
      .map(
        (name) =>
          `Disallowed component "<${name}>". Allowed: ${COMPONENT_NAMES.join(", ")}.`,
      ),
  );
}
