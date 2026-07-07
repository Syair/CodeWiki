/**
 * Reading a mutation endpoint's `fetch` Response into one uniform shape, so the
 * client's action hook decodes every endpoint the same way regardless of which
 * route it hit.
 *
 * The app's routes settled on one failure convention — JSON `{ error: string }`
 * (see `@/app/api/http`) — but the reader stays defensive: a stray plain-text
 * body or a bare status still yields a usable message. Success bodies are JSON
 * (or empty, for 204); a non-JSON success body degrades to `undefined` data
 * rather than throwing.
 */

export type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export async function readActionResponse<T>(
  res: Response,
): Promise<ActionResult<T>> {
  const raw = await res.text();
  if (res.ok) {
    return { ok: true, data: (raw ? safeJson(raw) : undefined) as T };
  }
  return { ok: false, error: errorMessage(raw, res.status) };
}

/** Extract a failure message: the `{ error }` field, else any text body, else
 *  a bare status line. */
function errorMessage(raw: string, status: number): string {
  const parsed = raw ? safeJson(raw) : undefined;
  if (parsed && typeof parsed === "object" && "error" in parsed) {
    const err = (parsed as { error: unknown }).error;
    if (typeof err === "string" && err) {
      // Some 400s (e.g. outline/edit's zod failures) carry a per-field `issues`
      // list; fold it into the message so that detail isn't dropped.
      const issues = (parsed as { issues?: unknown }).issues;
      if (Array.isArray(issues) && issues.length > 0) {
        return `${err}: ${issues.join("; ")}`;
      }
      return err;
    }
  }
  const trimmed = raw.trim();
  if (trimmed) return trimmed;
  return `Request failed (${status})`;
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
