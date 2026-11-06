/**
 * Lay a Page file down as a fixture, the way a `git pull` or a hand edit
 * would: straight to disk, outside Publication and its lock. Production
 * writes have no such door (ADR-0047); a test arranging the wiki dir needs
 * one.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pagePath } from "@/lib/wiki/store/layout";

export async function writePage(
  slug: string,
  source: string,
  options: { wikiDir: string; overwrite?: boolean },
): Promise<{ slug: string; path: string }> {
  const path = pagePath(options.wikiDir, slug);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, source, { encoding: "utf8", flag: options.overwrite ? "w" : "wx" });
  return { slug, path };
}
