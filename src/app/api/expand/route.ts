/**
 * POST /api/expand — the agent-facing expand endpoint (ADR-0014).
 *
 * Retrieve-or-generate, blocking, non-SSE (a plain JSON request/response suits
 * an agent's tool-call model better than an event stream):
 *   1. Resolve the target from the *request*, not the global currentPath, so an
 *      agent in project B never generates into project A (ADR-0009 fix).
 *   2. Dedup against existing coverage via the routing map — return the existing
 *      page if the concept is already covered (status: "exists").
 *   3. Otherwise generate a sub-page of `parentId`, stamped provenance
 *      "agent-expand", and return it (status: "created").
 */

import { detectAgents } from "@/lib/agents";
import { generatePage } from "@/lib/wiki/generate-page";
import { getTargetCwd } from "@/lib/wiki/target";
import {
  loadRoutingMap,
  writeRoutingMap,
  type RoutingMapEntry,
} from "@/lib/wiki/routing-map";
import { findCoverage } from "@/lib/wiki/expand";
import { createRateLimiter } from "@/lib/wiki/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Positive integer from env, else the default. */
function envInt(name: string, dflt: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

// Soft cap on agent-expand *generations* (dedup hits are free). Per-process.
const expandLimiter = createRateLimiter({
  limit: envInt("CODEWIKI_EXPAND_CAP", 10),
  windowMs: envInt("CODEWIKI_EXPAND_WINDOW_MS", 10 * 60_000),
});

type Body = {
  concept?: string;
  /** Forest parent's page id — the page the agent was reading when it hit a gap. */
  parentId?: string;
  /** Agent to generate with; defaults to the first available on PATH. */
  agentId?: string;
  /** Target codebase (the calling repo). Defaults to the registry's current. */
  cwd?: string;
};

function pageRef(entry: RoutingMapEntry) {
  return { id: entry.id, slug: entry.slug, title: entry.title, url: `/wiki/${entry.slug}` };
}

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const concept = body.concept?.trim();
  if (!concept) return Response.json({ error: "Missing concept" }, { status: 400 });

  const cwd = body.cwd ?? (await getTargetCwd());

  // Retrieve: dedup-at-source against existing coverage.
  const map = (await loadRoutingMap(cwd)) ?? (await writeRoutingMap(cwd));
  const hit = findCoverage(map, concept);
  if (hit) {
    return Response.json({ status: "exists", score: hit.score, page: pageRef(hit.entry) });
  }

  // Soft rate cap — only generations consume a slot, not the cheap dedup hits.
  const gate = expandLimiter.tryAcquire();
  if (!gate.ok) {
    return Response.json(
      { status: "rate-limited", retryAfterMs: gate.retryAfterMs },
      { status: 429, headers: { "Retry-After": String(Math.ceil(gate.retryAfterMs / 1000)) } },
    );
  }

  // Generate: requested agent, else the first available one.
  const agents = detectAgents();
  const agent = body.agentId
    ? agents.find((a) => a.id === body.agentId)
    : agents.find((a) => a.available);
  if (!agent) {
    return Response.json(
      { error: body.agentId ? "Unknown agentId" : "No agent available on PATH" },
      { status: 409 },
    );
  }
  if (!agent.available) {
    return Response.json({ error: `Agent "${agent.id}" not on PATH` }, { status: 409 });
  }

  const result = await generatePage({
    agent,
    topic: concept,
    cwd,
    parent: body.parentId ?? null,
    provenance: "agent-expand",
  });

  if (!result.ok) {
    return Response.json(
      { status: "error", phase: result.phase, errors: result.errors },
      { status: 500 },
    );
  }

  // generatePage already rebuilt the map; surface the new entry if present.
  const fresh = await loadRoutingMap(cwd);
  const entry = fresh?.pages.find((p) => p.slug === result.slug);
  return Response.json({
    status: "created",
    page: entry ? pageRef(entry) : { slug: result.slug, url: result.url },
  });
}
