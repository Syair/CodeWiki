/**
 * Cross-process generation budget for expand (ADR-0020).
 *
 * The soft cap on agent-expand *generations* (the dedup hits are free reads and
 * never counted) must be one budget per `.codewiki/`, shared by the web server
 * and every live-endpoint process — so an external agent can't bypass the UI's
 * cap by going through MCP. An in-memory limiter can't span processes, so the
 * window is persisted as a small list of generation timestamps under
 * `.codewiki/.locks/` (gitignored, like the lock).
 *
 * No separate synchronization is needed: this is only ever mutated while the
 * caller holds the global expand lock (see `expand-service.ts`), so the
 * read-modify-write is already serialized across processes.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WIKI_DIR } from "@/lib/wiki/read";

const BUDGET_FILE = ".locks/expand-budget.json";

export type BudgetDecision = { ok: true } | { ok: false; retryAfterMs: number };

function budgetPath(cwd: string): string {
  return join(cwd, WIKI_DIR, BUDGET_FILE);
}

async function readHits(cwd: string): Promise<number[]> {
  try {
    const parsed = JSON.parse(await readFile(budgetPath(cwd), "utf8")) as {
      hits?: unknown;
    };
    if (Array.isArray(parsed.hits)) {
      return parsed.hits.filter((n): n is number => typeof n === "number");
    }
  } catch {
    // missing or corrupt — start fresh
  }
  return [];
}

/**
 * Charge one generation against the sliding-window budget, persisting the new
 * window. Returns `{ ok: false, retryAfterMs }` (without charging) when the cap
 * is already reached. Must be called under the expand lock.
 */
export async function chargeGenerationBudget(
  cwd: string,
  opts: { limit: number; windowMs: number; now?: number },
): Promise<BudgetDecision> {
  const now = opts.now ?? Date.now();
  const hits = (await readHits(cwd)).filter((t) => t > now - opts.windowMs);

  if (hits.length >= opts.limit) {
    const retryAfterMs = hits[0] + opts.windowMs - now;
    return { ok: false, retryAfterMs: Math.max(0, retryAfterMs) };
  }

  hits.push(now);
  await mkdir(join(cwd, WIKI_DIR, ".locks"), { recursive: true });
  await writeFile(budgetPath(cwd), JSON.stringify({ hits }), "utf8");
  return { ok: true };
}
