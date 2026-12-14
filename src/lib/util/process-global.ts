/**
 * The one holder for state that must be a singleton per Node process.
 *
 * Next.js bundles each route on its own, so a module-level `Map` is one Map
 * *per route bundle*: `/api/outline/cancel` would abort a controller table
 * `/api/outline/approve` never wrote to, and a claim taken by one route would
 * be invisible to the next. A dev hot reload re-evaluates the module and would
 * orphan it the same way. Anchoring on `globalThis` under a registered symbol
 * gives every copy of the module the same value. Every process-wide table
 * (run ownership, Agent capacity pools, tracked Agent children, …) is
 * anchored here, never on a hand-named `globalThis` property.
 *
 * Only built-in containers belong here (`Map`, `Set`, plain records): a class
 * of our own is duplicated per bundle too, so an `instanceof` against it would
 * fail across routes.
 */
export function processGlobal<T>(key: string, create: () => T): T {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  const slot = Symbol.for(`codewiki.${key}`);
  if (!(slot in holder)) holder[slot] = create();
  return holder[slot] as T;
}

/**
 * Share pure, input-keyed results between the production reader and its
 * API bundles. Development reloads can change the parser or the rules
 * without changing any input, so their memos must die with the module.
 */
export function productionMemo<T>(key: string, create: () => T): T {
  return process.env.NODE_ENV === "production" ? processGlobal(`memo.${key}`, create) : create();
}
