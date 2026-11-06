/**
 * The one projection of a Routing map entry into the shape Planning shows an
 * Agent: identity, the reading lens (`type`), the structural job (`role`),
 * where it sits, and what it is for.
 *
 * Three call sites had written the same six-field literal — a Planning slice's
 * nearby pages, its Area context chain, and the Planning Brief (which called
 * the identical shape `PlanningBriefPage`). They must not drift apart: a slice
 * and the brief serialized beside it describe the same wiki to the same scout,
 * and the scout cache fingerprints both.
 */

import type { RoutingMapEntry } from "@/lib/wiki/store/routing-map";
import { roleOf, type PageType, type Role } from "@/lib/wiki/page/schema";

/** A Page as Planning points at it — enough to dedup and show at review. */
export type NearbyPage = {
  id: string;
  title: string;
  type: PageType;
  role: Role;
  parent: string | null;
  purpose: string;
};

/** Project one Routing map entry. **Role** is derived, never read raw. */
export function nearbyPageOf(page: RoutingMapEntry): NearbyPage {
  return {
    id: page.id,
    title: page.title,
    type: page.type,
    role: roleOf(page),
    parent: page.parent,
    purpose: page.purpose,
  };
}
