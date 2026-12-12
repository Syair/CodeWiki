/**
 * Browser transport for a process-owned run endpoint.
 *
 * Every `run-store` route speaks the same three verbs — POST to start (202 +
 * snapshot), GET to read `{ run }`, DELETE to cancel — so the client is one
 * factory rather than one module per operation. Each route family names its
 * own endpoint with it (`gen-run-client`, `categorize-client`,
 * `page-refresh-client`).
 *
 * Every verb answers an `ActionResult`, never a throw, so a polling caller can
 * decide whether one failed request matters: a dev-server restart mid-run
 * should surface an error, a single dropped poll while the Agent works should
 * not tear the UI down.
 */

import {
  deleteJson,
  getJson,
  postJson,
  type ActionResult,
} from "@/lib/http/action-result";
import type { RunRead } from "./run-model";

export type RunClient<TSnapshot, TStartBody> = {
  /** Start a run. A 409 (one already in flight) arrives as a failure with that status. */
  start(body: TStartBody): Promise<ActionResult<TSnapshot>>;
  read(expectedId?: string): Promise<ActionResult<RunRead<TSnapshot>>>;
  /**
   * `current` is the run the surface shows, for an endpoint whose cancel names
   * the run it stops. The transport keeps no run of its own: a late read must
   * not change which run a Cancel stops.
   */
  cancel(current?: TSnapshot | null): Promise<ActionResult<RunRead<TSnapshot>>>;
};

/**
 * `encode` turns what a surface starts a run with into the route's wire body,
 * so the encoding (an Agent selection's, say) is the client's, not each
 * caller's. Absent, the start value is the body.
 */
export function createRunClient<TSnapshot extends { id: string }, TStartBody = unknown>(
  endpoint: string,
  encode: (start: TStartBody) => unknown = (start) => start,
): RunClient<TSnapshot, TStartBody> {
  const named = (id: string) => `${endpoint}${endpoint.includes("?") ? "&" : "?"}runId=${encodeURIComponent(id)}`;
  return {
    start: (body) => postJson<TSnapshot>(endpoint, encode(body), { cache: "no-store" }),
    read: (id) => getJson<RunRead<TSnapshot>>(id === undefined ? endpoint : named(id)),
    cancel: async (current) => current
      ? deleteJson<RunRead<TSnapshot>>(named(current.id))
      : { ok: false, error: "There is no selected run to cancel." },
  };
}
