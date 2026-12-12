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

import { createHash, randomUUID } from "node:crypto";
import { dirname, relative, resolve } from "node:path";
import { readSaveDirectory, type SaveDirectory } from "@/lib/projects/workspace-location";
import { processGlobal } from "@/lib/util/process-global";

/** The query parameter a followed Ask citation carries to the Page reader. */
export const ASK_CHECKOUT_PARAM = "checkout";

/** The same checkout can be a member of several Workspaces. Keep its path off links. */
export function workspaceMemberId(workspaceId: string, identity: string): string {
  return createHash("sha256").update(JSON.stringify([workspaceId, identity])).digest("hex");
}

function identity(directory: SaveDirectory) {
  return [directory.path, String(directory.device), String(directory.inode)];
}

type ReaderTarget = { cwd: string; wikiDir: string };

function digest(target: ReaderTarget, source: SaveDirectory, wiki: SaveDirectory): string {
  return createHash("sha256")
    .update(JSON.stringify([target.cwd, target.wikiDir, identity(source), identity(wiki)]))
    .digest("hex");
}

// Planning can create a wiki after the reader opens. Until then pin its
// existing ancestor and exact destination. Promote once, on the first read
// of the created directory. Eviction or a server restart requires a reload.
type Bootstrap = { parent: string; prior: string; created?: string };
const pending = processGlobal("reader.bootstrap", () => new Map<string, Bootstrap>());

async function directory(path: string) {
  try {
    return await readSaveDirectory(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readerCheckoutToken(target: ReaderTarget): Promise<string> {
  const [source, wiki] = await Promise.all([readSaveDirectory(target.cwd), directory(target.wikiDir)]);
  if (wiki) return digest(target, source, wiki);
  let parent = dirname(target.wikiDir);
  for (;;) {
    const ancestor = await directory(parent);
    if (ancestor) {
      const prior = digest(target, source, ancestor);
      for (const [key, pin] of pending) {
        if (!pin.created && pin.prior === prior) return key;
      }
      const key = `new-${randomUUID()}`;
      if (pending.size >= 256) pending.delete(pending.keys().next().value!);
      pending.set(key, { parent, prior });
      return key;
    }
    if (dirname(parent) === parent) throw new Error("Wiki parent unavailable");
    parent = dirname(parent);
  }
}

export async function matchesReaderCheckout(target: ReaderTarget, expected: string): Promise<boolean> {
  const [source, wiki] = await Promise.all([readSaveDirectory(target.cwd), directory(target.wikiDir)]);
  const pin = pending.get(expected);
  if (!pin) return !!wiki && digest(target, source, wiki) === expected;
  const parent = await readSaveDirectory(pin.parent);
  if (digest(target, source, parent) !== pin.prior) return false;
  if (!wiki) return pin.created === undefined;
  if (wiki.path !== resolve(parent.path, relative(pin.parent, target.wikiDir))) return false;
  const current = digest(target, source, wiki);
  pin.created ??= current;
  return current === pin.created;
}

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
