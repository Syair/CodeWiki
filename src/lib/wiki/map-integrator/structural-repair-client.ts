/**
 * Browser transport for the structural repair of a Feature
 * (`/api/feature-map/repair`): its review, and the write the reviewer approves.
 */

import { postJson, type ActionResult } from "@/lib/http/action-result";
import type { StructuralRepair, StructuralRepairPreview } from "./structural-repair";

const REPAIR = "/api/feature-map/repair";

/** The repair as the review shows it, built on the map as it is now. Nothing is written. */
export function previewRepair(
  featureId: string,
  repair: StructuralRepair,
): Promise<ActionResult<Omit<StructuralRepairPreview, "ok">>> {
  return postJson(REPAIR, { decision: "preview", featureId, repair }, { cache: "no-store" });
}

/** Write the repair. `revision` is the map revision its review was shown against. */
export function applyRepair(
  featureId: string,
  repair: StructuralRepair,
  revision: string,
): Promise<ActionResult<{ revision: string; captured: number }>> {
  return postJson(REPAIR, { decision: "apply", featureId, repair, revision }, { cache: "no-store" });
}
