/**
 * POST /api/area/detail — Round-2 area deepening (ADR-0022, COD-39/COD-40).
 *
 * Given an Area's **overview** page, propose its detail pages scoped to the
 * Area's files (recovered from the overview's own citations) and, unless
 * `proposeOnly`, generate each as a **child** of the overview via the existing
 * `expandConcept` primitive — so Round 2 inherits dedup, the generation budget,
 * the cross-process lock, and forest parenting for free.
 */

import { collectAgentOutput, detectAgents, invokeAgent } from "@/lib/agents";
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import { readPage } from "@/lib/wiki/read";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  areaFilesFromReferences,
  proposeAreaDetail,
} from "@/lib/wiki/code-graph/area-detail";
import type { Invoke } from "@/lib/wiki/code-graph/area-outline";
import { expandConcept } from "@/lib/wiki/expand-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  /** Slug of the Area overview page to deepen. */
  slug?: string;
  /** Agent to generate with; defaults to the first available on PATH. */
  agentId?: string;
  /** If true, return proposals without generating any pages. */
  proposeOnly?: boolean;
  /** Target codebase. Defaults to the registry's current. */
  cwd?: string;
};

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const slug = body.slug?.trim();
  if (!slug) return Response.json({ error: "Missing slug" }, { status: 400 });

  const cwd = body.cwd ?? (await getTargetCwd());
  const wikiDir = await getWikiDir(cwd);

  const raw = await readPage(slug, wikiDir);
  if (!raw) return Response.json({ error: `No page "${slug}"` }, { status: 404 });
  const page = splitPage(raw.source);
  if (!page) {
    return Response.json({ error: "Page frontmatter did not parse" }, { status: 422 });
  }
  if (page.frontmatter.type !== "overview") {
    return Response.json(
      { error: "Round-2 detail planning is only for Area overview pages" },
      { status: 400 },
    );
  }

  const files = areaFilesFromReferences(page.frontmatter.references);
  if (files.length === 0) {
    return Response.json(
      { error: "Overview cites no files — nothing to scope detail pages to" },
      { status: 400 },
    );
  }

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

  const invoke: Invoke = async (prompt) => {
    const child = invokeAgent(agent, prompt, { cwd });
    const collected = await collectAgentOutput(child, {});
    return {
      stdout: collected.stdout,
      code: collected.code ?? 0,
      stderr: collected.stderr ?? "",
    };
  };

  const proposed = await proposeAreaDetail({
    areaTitle: page.frontmatter.title,
    files,
    invoke,
  });
  if (!proposed.ok) {
    return Response.json({ error: proposed.error }, { status: 502 });
  }

  if (body.proposeOnly) {
    return Response.json({ areaTitle: page.frontmatter.title, files, proposed: proposed.pages });
  }

  // Generate each proposed page as a child of the overview. parentId is the
  // overview's forest id (ADR-0013); expandConcept dedups + budgets + locks.
  const parentId = page.frontmatter.id ?? null;
  const created: { title: string; status: string; slug?: string; url?: string }[] = [];
  for (const p of proposed.pages) {
    const outcome = await expandConcept({ cwd, wikiDir, concept: p.title, parentId, agent });
    created.push({
      title: p.title,
      status: outcome.status,
      slug: "page" in outcome ? outcome.page.slug : undefined,
      url: "page" in outcome ? outcome.page.url : undefined,
    });
  }

  return Response.json({
    areaTitle: page.frontmatter.title,
    files,
    proposed: proposed.pages,
    created,
  });
}
