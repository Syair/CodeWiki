import { readFile } from "node:fs/promises";
import { routingMapPath } from "@/lib/wiki/store/layout";
import { parseRoutingMap, type RoutingMap } from "@/lib/wiki/store/routing-map";

/**
 * What the committed `index.json` holds, or null when it is missing or not a
 * valid map: for a test asserting what a writer persisted. No trust check — a
 * reader under test takes its map from `loadOrBuildRoutingMap`.
 */
export async function readCommittedRoutingMap(wikiDir: string): Promise<RoutingMap | null> {
  try {
    return parseRoutingMap(await readFile(routingMapPath(wikiDir), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
