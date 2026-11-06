/**
 * Hold the wiki write lock the way another process would, for tests that pin
 * when an operation may touch the wiki. A writer that decides what to write
 * from what it read must wait such a holder out rather than degrade to an
 * unlocked write after a plain write's short wait (ADR-0020).
 */
import { acquireCrossProcessLock, releaseCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { wikiWriteLockDir } from "@/lib/wiki/layout";

/** Longer than a plain write's wait, far shorter than a transaction's. */
export const PAST_PLAIN_WRITE_WAIT_MS = 800;

export async function holdWikiLock(wikiDir: string): Promise<() => Promise<void>> {
  const token = await acquireCrossProcessLock(wikiWriteLockDir(wikiDir));
  if (token === null) throw new Error(`holdWikiLock: the wiki lock for ${wikiDir} is already held`);
  return () => releaseCrossProcessLock(wikiWriteLockDir(wikiDir), token);
}

export const pastPlainWriteWait = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, PAST_PLAIN_WRITE_WAIT_MS));
