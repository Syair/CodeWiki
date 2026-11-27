/**
 * Browser transport for the Successor binding of a Feature's link
 * (`/api/feature-map/bind-successor`): its review, and the write the reviewer approves.
 */

import { postJson, type ActionResult } from "@/lib/http/action-result";
import type { SuccessorLink, SuccessorBindingPreview, SuccessorBindingResult } from "./successor-binding";

const BIND_SUCCESSOR = "/api/feature-map/bind-successor";

type Ok<T> = T extends { ok: true } ? Omit<T, "ok"> : never;

/** The successor as the wiki records it now, and the map revision it was read at. Nothing is written. */
export function previewSuccessorBind(featureId: string, link: SuccessorLink): Promise<ActionResult<Ok<SuccessorBindingPreview>>> {
  return postJson(BIND_SUCCESSOR, { decision: "preview", featureId, link }, { cache: "no-store" });
}

/** Write the binding. `revision` is the map revision its review was shown against. */
export function applySuccessorBind(
  featureId: string,
  link: SuccessorLink,
  revision: string,
): Promise<ActionResult<Ok<SuccessorBindingResult>>> {
  return postJson(BIND_SUCCESSOR, { decision: "apply", featureId, link, revision }, { cache: "no-store" });
}
