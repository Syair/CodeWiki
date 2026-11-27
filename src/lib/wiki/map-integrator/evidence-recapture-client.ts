/**
 * Browser transport for capturing Map evidence again on the Trunk
 * (`/api/feature-map/recapture`): its review, and the write the reviewer approves.
 */

import { postJson, type ActionResult } from "@/lib/http/action-result";
import type { RecapturePlan, RecaptureResult } from "./evidence-recapture";

const RECAPTURE = "/api/feature-map/recapture";

type Ok<T> = T extends { ok: true } ? Omit<T, "ok"> : never;

/** Each Feature holding a capture off the line, and what would be done with it. Nothing is written. */
export function previewRecapture(): Promise<ActionResult<Ok<RecapturePlan>>> {
  return postJson(RECAPTURE, { decision: "preview" }, { cache: "no-store" });
}

/** Capture again. `revision` is the map revision the review was shown against. */
export function applyRecapture(revision: string): Promise<ActionResult<Ok<RecaptureResult>>> {
  return postJson(RECAPTURE, { decision: "apply", revision }, { cache: "no-store" });
}
