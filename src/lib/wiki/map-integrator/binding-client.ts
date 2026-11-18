/**
 * Browser transport for the bindings that were refused
 * (`/api/feature-map/bind`): the list, and the retry of one.
 */

import { getJson, postJson, type ActionResult } from "@/lib/http/action-result";
import type { FailedBinding } from "./binding-store";

const BIND = "/api/feature-map/bind";

export function readFailedBindingList(): Promise<ActionResult<{ failed: FailedBinding[] }>> {
  return getJson<{ failed: FailedBinding[] }>(BIND, { cache: "no-store" });
}

/** Retry the recorded binding `id` by itself. Calls no Agent and writes no Page. */
export function retryFailedBinding(id: string): Promise<ActionResult<{ state: "bound" | "unchanged" }>> {
  return postJson<{ state: "bound" | "unchanged" }>(BIND, { id }, { cache: "no-store" });
}
