/**
 * The bindings that were refused, kept so each can be retried by itself.
 *
 * Machine-local state under the wiki dir's `.cache/`, never committed: a
 * refused binding is a fact about one run on one checkout, and the Feature
 * map already says the truth a reader needs, that the link is `pending`.
 * Losing the file loses the retry entries and nothing else, so a file that
 * cannot be read counts as empty.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { shortSha } from "@/lib/util/hash";
import { cacheDir } from "@/lib/wiki/store/layout";
import { ensureWikiCacheDir } from "@/lib/wiki/store/wiki-dir-hygiene";

const FailedBindingSchema = z.object({
  id: z.string(),
  featureId: z.string(),
  slug: z.string(),
  pageId: z.string().optional(),
  linkPage: z.boolean(),
  /** The Project id the run that failed expected of the wiki. */
  projectId: z.string().nullable(),
  code: z.string(),
  message: z.string(),
  failedAt: z.string(),
});

const StoreSchema = z.object({ version: z.literal(1), failed: z.array(FailedBindingSchema) });

export type FailedBinding = z.infer<typeof FailedBindingSchema>;

type BindingKey = { featureId: string; slug: string; linkPage: boolean };

function storePath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "feature-bindings.json");
}

/** One entry per Feature, Page and kind of link: a second failure replaces the first. */
export function bindingId(key: BindingKey): string {
  return shortSha(`${key.featureId}\n${key.slug}\n${key.linkPage ? "page" : "chart"}`, 16);
}

export async function readFailedBindings(wikiDir: string): Promise<FailedBinding[]> {
  try {
    const parsed = StoreSchema.safeParse(JSON.parse(await readFile(storePath(wikiDir), "utf8")));
    return parsed.success ? parsed.data.failed : [];
  } catch {
    return [];
  }
}

async function write(wikiDir: string, failed: FailedBinding[]): Promise<void> {
  await ensureWikiCacheDir(wikiDir);
  await atomicReplace(storePath(wikiDir), JSON.stringify({ version: 1, failed }, null, 2) + "\n");
}

export async function recordFailedBindings(
  wikiDir: string,
  failures: readonly (BindingKey & { pageId?: string; projectId: string | null; code: string; message: string })[],
  now: Date,
): Promise<void> {
  if (failures.length === 0) return;
  const entries = failures.map((failure) => ({
    id: bindingId(failure),
    featureId: failure.featureId,
    slug: failure.slug,
    ...(failure.pageId ? { pageId: failure.pageId } : {}),
    linkPage: failure.linkPage,
    projectId: failure.projectId,
    code: failure.code,
    message: failure.message,
    failedAt: now.toISOString(),
  }));
  const replaced = new Set(entries.map((entry) => entry.id));
  const kept = (await readFailedBindings(wikiDir)).filter((entry) => !replaced.has(entry.id));
  await write(wikiDir, [...kept, ...entries]);
}

/** Drop the entries of bindings that held. Touches no file when none is recorded. */
export async function forgetBindings(wikiDir: string, settled: readonly BindingKey[]): Promise<void> {
  if (settled.length === 0) return;
  const gone = new Set(settled.map(bindingId));
  const current = await readFailedBindings(wikiDir);
  const kept = current.filter((entry) => !gone.has(entry.id));
  if (kept.length !== current.length) await write(wikiDir, kept);
}
