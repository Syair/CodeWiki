/**
 * Shared expand orchestration (ADR-0020; web-only since ADR-0027).
 *
 * The retrieve-or-generate critical section behind the web reader's
 * Selection→expand — the one caller with no agent in the loop, so spawning a
 * generation Agent is necessary there. The MCP live endpoint no longer
 * exposes expand (ADR-0027): its caller is itself an agent, and its write
 * path is Direct authoring (`save-page.ts`), which shares this module's lock
 * and dedup rule (`findDuplicate`).
 *
 *   1. dedup (`findDuplicate`) — no lock; the common case returns instantly
 *   2. acquire the global expand lock (busy on timeout)
 *   3. re-check dedup under the lock (a racing expand may have just created it)
 *   4. charge the cross-process generation budget (rate-limited when full)
 *   5. generate, write, rebuild the routing map
 *
 * The caller resolves its own Agent (the HTTP route falls back to the first
 * available) and maps the {@link ExpandOutcome} onto its transport (HTTP
 * status codes).
 */

import type { Agent } from "@/lib/agents";
import { findDuplicate } from "@/lib/wiki/expand";
// Type-only: generatePage statically pulls the Next MDX/RSC runtime (render.tsx)
// and tree-sitter. We load it *dynamically* in the generate branch (below) so
// the live endpoint's static module graph stays Next-free.
import type {
  GenEvent,
  GenerateOptions,
  GenerateResult,
} from "@/lib/wiki/generate-page";
import {
  loadRoutingMap,
  loadOrBuildRoutingMap,
  type RoutingMapEntry,
} from "@/lib/wiki/routing-map";
import { withExpandLock } from "@/lib/wiki/expand-lock";
import { chargeGenerationBudget } from "@/lib/wiki/expand-budget";
import { canonicalPageUrl } from "@/lib/wiki/page-url";

export type PageRef = { id: string; slug: string; title: string; url: string };

export function pageRef(entry: RoutingMapEntry): PageRef {
  return {
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    url: canonicalPageUrl(entry),
  };
}

export type ExpandOutcome =
  | { status: "exists"; score: number; page: PageRef }
  | { status: "created"; page: PageRef }
  | { status: "busy" }
  | { status: "rate-limited"; retryAfterMs: number }
  | { status: "generation-failed"; phase: string; errors: string[] };

/** Positive integer from env, else the default. */
function envInt(name: string, dflt: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

export type ExpandConceptOptions = {
  cwd: string;
  /** Wiki output dir (ADR-0023): lock, budget, routing map, and page writes. */
  wikiDir: string;
  concept: string;
  /** Forest parent's page id — the page the caller was reading when it hit a gap. */
  parentId?: string | null;
  /** Resolved Agent used only if generation is actually needed. */
  agent: Agent;
  /** Forwarded generation phase events (for MCP progress notifications). */
  onEvent?: (event: GenEvent) => void;
  /** Generation cap and window; default to env/10-per-10min. */
  limit?: number;
  windowMs?: number;
  /** How long to wait for the lock before returning `busy`. */
  lockWaitMs?: number;
  /** Injectable clock + generator (tests). */
  now?: number;
  generate?: (opts: GenerateOptions) => Promise<GenerateResult>;
};

export async function expandConcept(
  opts: ExpandConceptOptions,
): Promise<ExpandOutcome> {
  const { cwd, wikiDir, concept, agent } = opts;

  // 1. Dedup-at-source — no lock; the overwhelmingly common path.
  const hit = findDuplicate(await loadOrBuildRoutingMap(wikiDir), concept);
  if (hit) return { status: "exists", score: hit.score, page: pageRef(hit.entry) };

  // 2. Serialize the generate critical section across processes.
  const result = await withExpandLock<ExpandOutcome>(
    wikiDir,
    async () => {
      // 3. Re-check dedup: a racing expand may have created it while we waited.
      const reHit = findDuplicate(await loadOrBuildRoutingMap(wikiDir), concept);
      if (reHit) {
        return { status: "exists", score: reHit.score, page: pageRef(reHit.entry) };
      }

      // 4. Charge the shared budget (generations only). Safe to mutate here —
      //    we hold the lock, so the read-modify-write is serialized.
      const budget = await chargeGenerationBudget(wikiDir, {
        limit: opts.limit ?? envInt("CODEWIKI_EXPAND_CAP", 10),
        windowMs: opts.windowMs ?? envInt("CODEWIKI_EXPAND_WINDOW_MS", 10 * 60_000),
        now: opts.now,
      });
      if (!budget.ok) {
        return { status: "rate-limited", retryAfterMs: budget.retryAfterMs };
      }

      // 5. Generate, write, rebuild (generatePage rebuilds the map itself).
      //    Loaded lazily so the Next MDX/RSC runtime is only pulled when a
      //    generation actually happens — never on exists/busy/rate-limited.
      const generate =
        opts.generate ??
        (await import("@/lib/wiki/generate-page")).generatePage;
      const gen = await generate({
        agent,
        topic: concept,
        cwd,
        wikiDir,
        parent: opts.parentId ?? null,
        provenance: "agent-expand",
        onEvent: opts.onEvent,
      });
      if (!gen.ok) {
        return { status: "generation-failed", phase: gen.phase, errors: gen.errors };
      }

      const after = await loadRoutingMap(wikiDir);
      const entry = after?.pages.find((p) => p.slug === gen.slug);
      return {
        status: "created",
        page: entry
          ? pageRef(entry)
          : { id: "", slug: gen.slug, title: concept, url: gen.url },
      };
    },
    { waitMs: opts.lockWaitMs },
  );

  if (!result.ok) return { status: "busy" };
  return result.value;
}
