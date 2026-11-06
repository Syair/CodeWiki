import { ALLOWED_COMPONENT_NAMES } from "./component-vocabulary";
import { scannableBody } from "./page/body-view";

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

const ALLOWED = new Set<string>(ALLOWED_COMPONENT_NAMES);

/**
 * Walk the MDX body for PascalCase JSX tag names and verify each is in the
 * locked component allowlist. This is the post-validation gate from ADR-0007.
 *
 * Implementation note: this is regex-based scanning, not AST parsing. False
 * positives could happen inside JSX expressions containing string literals
 * that look like tags; we accept that — the prose view hides fences, inline
 * code and template literals, which covers the common cases, and the cost of
 * a false positive is a single validation retry, not a wrong page.
 */
export function validateComponents(source: string): ValidationResult {
  const body = scannableBody(source);

  const tagPattern = /<([A-Z][A-Za-z0-9]*)\b/g;
  const found = new Set<string>();
  for (const match of body.matchAll(tagPattern)) {
    found.add(match[1]);
  }

  const disallowed = [...found].filter((name) => !ALLOWED.has(name));
  if (disallowed.length === 0) return { ok: true };

  return {
    ok: false,
    errors: disallowed.map(
      (name) =>
        `Disallowed component "<${name}>". Allowed: ${[...ALLOWED].sort().join(", ")}.`,
    ),
  };
}
