/**
 * An opaque name for one physical checkout under one Project id (COD-305).
 * Workspace Ask checks a cited Page's owner before following its link, then
 * redirects to the Page's canonical URL, which resolves the Project id again
 * in a second request. Two checkouts can hold that id, and its binding can
 * move between the two requests, so the redirect carries this token and the
 * Page reader serves the Page only when the checkout it is about to read is
 * the one that was checked.
 *
 * A digest of the Project id and the file identities of the source and wiki
 * directories: no path reaches the URL, and a moved or replaced directory
 * changes it.
 */

import { createHash } from "node:crypto";
import { readSaveDirectory, type SaveDirectory } from "@/lib/projects/workspace-location";

/** The query parameter a followed Ask citation carries to the Page reader. */
export const ASK_CHECKOUT_PARAM = "checkout";

export function checkoutToken(projectId: string, source: SaveDirectory, wiki: SaveDirectory): string {
  return createHash("sha256")
    .update(JSON.stringify([projectId, String(source.device), String(source.inode), String(wiki.device), String(wiki.inode)]))
    .digest("hex");
}

/** The token of the checkout a reader target reads under `projectId`; null when either directory cannot be read. */
export async function readCheckoutToken(
  projectId: string,
  target: { cwd: string; wikiDir: string },
): Promise<string | null> {
  try {
    const [source, wiki] = await Promise.all([readSaveDirectory(target.cwd), readSaveDirectory(target.wikiDir)]);
    return checkoutToken(projectId, source, wiki);
  } catch {
    return null;
  }
}

/**
 * Whether a reader request is refused: it carries a checked checkout's token
 * (`ASK_CHECKOUT_PARAM`) and the checkout it would read under `projectId` is
 * another one, or cannot be read. A request without the parameter is never
 * refused here.
 */
export async function refusesCheckedCheckout(
  query: Record<string, string | string[] | undefined>,
  projectId: string | null,
  target: { cwd: string; wikiDir: string },
): Promise<boolean> {
  const checked = query[ASK_CHECKOUT_PARAM];
  if (checked === undefined) return false;
  const now = projectId ? await readCheckoutToken(projectId, target) : null;
  return typeof checked !== "string" || now === null || now !== checked;
}
