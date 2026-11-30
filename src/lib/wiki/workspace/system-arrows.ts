/**
 * What the Workspace diagram's page says of an arrow, kept apart from
 * `system-diagram.ts` because that module reads the members' checkouts and
 * this one is read in the browser too.
 */

import type { SystemArrow } from "./system-diagram";

/** A route as a reader names it: its method, when it has one, and its path. */
export function routeName(route: { method: string | null; path: string }): string {
  return route.method ? `${route.method} ${route.path}` : route.path;
}

/** An arrow that carries a hand-over no one verified, or an API call that is only a guess: its label is marked. */
export function unsure(arrow: SystemArrow): boolean {
  if (arrow.kind === "hand-over") return arrow.handOvers.some((handOver) => handOver.unverified);
  return arrow.kind === "api" && arrow.certainty === "guess";
}
