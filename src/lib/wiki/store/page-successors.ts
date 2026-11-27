/**
 * Where a dissolved Page went: the Page a structural change (a Consolidation
 * merge, a Category pass, Refresh Areas) folded it into, or none for a Page
 * that was only deleted.
 *
 * A Page id is never reused, so once a Page is dissolved nothing on disk says
 * where it went except this record. The CrossLinks between Pages are rewritten
 * by the change itself; the Feature map is a separate file the change never
 * writes, and its links read this record to offer the successor. It is
 * committed with the wiki: a checkout that pulls a merge needs it as much as
 * the one that made it.
 *
 * The record is consulted only for an id no Page holds, so an entry for a Page
 * that is on disk (restored, say) says nothing. Successors chain: a Page merged
 * into one that was later merged reads as merged into the last.
 *
 * The record never stops a structural change. One that cannot be read is
 * read as empty and left as it is, never overwritten: it may hold history
 * nobody can rebuild.
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { isValidPageId, type PageId } from "@/lib/wiki/page/id-format";
import { pageIdKey } from "@/lib/wiki/page/page-url";
import { pageSuccessorsPath } from "./layout";

const PageIdSchema = z.string().transform((value, ctx): PageId => {
  if (isValidPageId(value)) return value;
  ctx.addIssue({ code: "custom", message: `${JSON.stringify(value)} is not a Page id` });
  return z.NEVER;
});

const DissolvedPageSchema = z.strictObject({
  pageId: PageIdSchema,
  /** Its title when it was dissolved, for a link that names it. */
  title: z.string(),
  /** The Page it was folded into; null when it was deleted with no successor. */
  successor: PageIdSchema.nullable(),
  dissolvedAt: z.string(),
});

const FileSchema = z.strictObject({ version: z.literal(1), dissolved: z.array(DissolvedPageSchema) });

export type DissolvedPage = z.output<typeof DissolvedPageSchema>;

/** The record, by {@link pageIdKey} of the dissolved id. */
export type PageSuccessors = ReadonlyMap<string, DissolvedPage>;

export const NO_PAGE_SUCCESSORS: PageSuccessors = new Map();

type Read = { kind: "absent" } | { kind: "ok"; dissolved: DissolvedPage[] } | { kind: "unreadable" };

async function readRecord(wikiDir: string): Promise<Read> {
  let text: string;
  try {
    text = await readFile(pageSuccessorsPath(wikiDir), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
  try {
    const parsed = FileSchema.safeParse(JSON.parse(text));
    return parsed.success ? { kind: "ok", dissolved: parsed.data.dissolved } : { kind: "unreadable" };
  } catch {
    return { kind: "unreadable" };
  }
}

function byId(dissolved: readonly DissolvedPage[]): PageSuccessors {
  return new Map(dissolved.map((entry) => [pageIdKey(entry.pageId), entry]));
}

export async function readPageSuccessors(wikiDir: string): Promise<PageSuccessors> {
  const read = await readRecord(wikiDir);
  return read.kind === "ok" ? byId(read.dissolved) : NO_PAGE_SUCCESSORS;
}

/**
 * Add what one structural change dissolved. A Page dissolved again (restored,
 * then merged once more) keeps only its latest entry. Returns false, writing
 * nothing, when the record on disk cannot be read.
 */
export async function recordDissolvedPages(
  wikiDir: string,
  pages: readonly Omit<DissolvedPage, "dissolvedAt">[],
  now: Date,
): Promise<boolean> {
  if (pages.length === 0) return true;
  const read = await readRecord(wikiDir);
  if (read.kind === "unreadable") return false;
  const record = new Map(byId(read.kind === "ok" ? read.dissolved : []));
  for (const page of pages) record.set(pageIdKey(page.pageId), { ...page, dissolvedAt: now.toISOString() });
  // Sorted by id, so two checkouts that record the same merges write the same bytes.
  const dissolved = [...record.values()].sort((a, b) => (pageIdKey(a.pageId) < pageIdKey(b.pageId) ? -1 : 1));
  await atomicReplace(pageSuccessorsPath(wikiDir), JSON.stringify({ version: 1, dissolved }, null, 2) + "\n");
  return true;
}

/**
 * The Page that holds what `pageId` held now: its recorded successor, followed
 * through every later dissolve to the first id `holds` knows. Null when the
 * record knows nothing of the id, when it was deleted with no successor, or
 * when the chain ends at an id no Page holds.
 */
export function liveSuccessor(
  record: PageSuccessors,
  pageId: PageId,
  holds: (pageId: PageId) => boolean,
): PageId | null {
  const seen = new Set<string>();
  let current: PageId = pageId;
  for (;;) {
    const key = pageIdKey(current);
    // A cycle only a hand edit could make: it leads to no Page.
    if (seen.has(key)) return null;
    seen.add(key);
    const next = record.get(key)?.successor ?? null;
    if (next === null) return null;
    if (holds(next)) return next;
    current = next;
  }
}
