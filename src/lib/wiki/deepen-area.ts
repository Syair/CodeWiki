/**
 * Round-2 area deepening (ADR-0022, COD-39/COD-40) as one domain operation.
 *
 * Given an Area's **overview** page, propose its detail pages — scoped to the
 * Area's files, recovered from the overview's own citations — and, unless
 * `proposeOnly`, generate each as a **child** of the overview via `expandConcept`
 * so Round 2 inherits dedup, the generation budget, the cross-process lock, and
 * forest parenting for free.
 *
 * This is the sibling of `expandConcept`: the whole "given an overview, deepen
 * it" sequence lives here behind one interface, so both the HTTP route and (in
 * future) the Live endpoint can drive it without re-assembling the steps, and so
 * the orchestration is testable without an HTTP request. The route stays a thin
 * adapter that maps the {@link DeepenAreaResult} onto status codes.
 *
 * The Agent is resolved lazily (`resolveAgent` thunk) and only after the page is
 * validated, so a non-overview slug fails fast without requiring an Agent — the
 * ordering the route had inline.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Agent, ResolveAgentResult } from "@/lib/agents";
import { readPage } from "@/lib/wiki/read";
import { splitPage } from "@/lib/drift/frontmatter";
import { roleOf } from "@/lib/wiki/schema";
import {
  areaFilesFromReferences,
  proposeAreaDetail,
} from "@/lib/wiki/code-graph/area-detail";
import { collectIntentMarkers } from "@/lib/wiki/code-graph/intent-markers";
import { expandConcept } from "@/lib/wiki/expand-service";
import type { ProposedPage } from "@/lib/wiki/outline-schema";

/** Cap on intent markers fed to the detail prompt, to bound its size. */
const MAX_INTENT_MARKERS = 80;

/** One generated (or deduped) detail page's outcome. */
export type DeepenedChild = {
  title: string;
  status: string;
  slug?: string;
  url?: string;
};

export type DeepenAreaResult =
  | { status: "not-found" }
  | { status: "unparseable" }
  | { status: "not-overview" }
  | { status: "no-files" }
  | {
      status: "agent-unavailable";
      reason: "unknown" | "unavailable" | "none-available" | "unknown-model";
      error: string;
    }
  | { status: "propose-failed"; error: string }
  | {
      status: "ok";
      areaTitle: string;
      /** The overview's forest id — the parent for its detail pages (COD-71). */
      parentId: string | null;
      files: string[];
      proposed: ProposedPage[];
      /** Empty when `proposeOnly` — nothing was generated. */
      created: DeepenedChild[];
    };

export type DeepenAreaOptions = {
  cwd: string;
  wikiDir: string;
  /** Slug of the Area overview page to deepen. */
  slug: string;
  /** Resolve the generation Agent — called only after the page validates. */
  resolveAgent: () => ResolveAgentResult;
  /** Return the proposal without generating any pages. */
  proposeOnly?: boolean;
  /** Inject the area file reader for tests; defaults to `<cwd>/<relPath>`. */
  readAreaFile?: (relPath: string) => Promise<string>;
  /**
   * The exact files the detail prompt must be scoped to (COD-94, AC#1). When a
   * Coverage-scoped Area plan (COD-71) drives this, it passes the Area's current
   * non-**Documented** target gaps — already degree-ranked and degree-capped by
   * `startAreaPlan` into `PlanningScope` — so the prompt cites *exactly* the
   * measured target set. Omitted for the legacy whole-Area deepen, which recovers
   * every claimed file from the overview's citations (`areaFilesFromReferences`).
   */
  targetFiles?: string[];
};

export async function deepenArea(
  opts: DeepenAreaOptions,
): Promise<DeepenAreaResult> {
  const { cwd, wikiDir, slug, proposeOnly } = opts;
  const readAreaFile =
    opts.readAreaFile ?? ((p: string) => readFile(join(cwd, p), "utf8"));

  const raw = await readPage(slug, wikiDir);
  if (!raw) return { status: "not-found" };
  const page = splitPage(raw.source);
  if (!page) return { status: "unparseable" };
  if (roleOf(page.frontmatter) !== "area") return { status: "not-overview" };

  // A Coverage-scoped plan (COD-71/COD-94) supplies the exact non-Documented
  // target set; the legacy whole-Area deepen recovers every claimed file from the
  // overview's own citations. The scoped set is passed through verbatim — never
  // re-sorted or re-truncated — so the prompt scope equals the measured scope.
  const scoped = opts.targetFiles && opts.targetFiles.length > 0;
  const files = scoped
    ? opts.targetFiles!
    : areaFilesFromReferences(page.frontmatter.references);
  if (files.length === 0) return { status: "no-files" };

  const resolved = opts.resolveAgent();
  if (!resolved.ok) {
    return { status: "agent-unavailable", reason: resolved.reason, error: resolved.message };
  }
  const agent: Agent = resolved.agent;

  // Surface the documented "why" (NOTE/WHY/HACK/… comments) from this Area's
  // files so the detail outline can fold the rationale into pages (COD-52/COD-55).
  const markers = (await collectIntentMarkers(files, readAreaFile)).slice(
    0,
    MAX_INTENT_MARKERS,
  );

  const proposed = await proposeAreaDetail({
    areaTitle: page.frontmatter.title,
    files,
    markers,
    agent,
    cwd,
    // Scoped runs are pre-bounded, so show every target file (no lexicographic
    // first-N cut); the legacy path keeps proposeAreaDetail's default cap.
    ...(scoped ? { filesLimit: files.length } : {}),
  });
  if (!proposed.ok) return { status: "propose-failed", error: proposed.error };

  const areaTitle = page.frontmatter.title;
  // The overview's forest id (ADR-0013) — the parent for its detail pages.
  const parentId = page.frontmatter.id ?? null;
  if (proposeOnly) {
    return { status: "ok", areaTitle, parentId, files, proposed: proposed.pages, created: [] };
  }

  // Generate each proposed page as a child of the overview; expandConcept
  // dedups + budgets + locks.
  const created: DeepenedChild[] = [];
  for (const p of proposed.pages) {
    const outcome = await expandConcept({
      cwd,
      wikiDir,
      concept: p.title,
      parentId,
      agent,
    });
    created.push({
      title: p.title,
      status: outcome.status,
      slug: "page" in outcome ? outcome.page.slug : undefined,
      url: "page" in outcome ? outcome.page.url : undefined,
    });
  }

  return { status: "ok", areaTitle, parentId, files, proposed: proposed.pages, created };
}
