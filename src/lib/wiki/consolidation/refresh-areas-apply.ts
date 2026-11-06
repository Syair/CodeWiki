import type { PageDoc } from "@/lib/wiki/store/wiki-pages";
import { withStructuralChange, type StructuralPass } from "@/lib/wiki/publication/commit";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { StructuralRefusal } from "@/lib/wiki/publication/publication-errors";
import type { GitPort } from "@/lib/git";
import {
  buildAreaRefreshPlan,
  type AreaRefreshPlan,
  type AreaRefreshStrategy,
  type AreaSuccessor,
} from "./refresh-areas";
import { areaRefreshToken, type NamedNewArea } from "./refresh-areas-service";
import { buildCoverageGraph, computeCoverage, type CoverageReport } from "@/lib/wiki/coverage/coverage";
import { validateAreaNames } from "@/lib/wiki/planning/area-naming";
import { loadOrBuildRoutingMapReadOnly, type RoutingMap } from "@/lib/wiki/store/routing-map";
import { fileReferences } from "@/lib/wiki/page/file-references";

export type ApplyAreaRefreshResult = {
  map: RoutingMap;
  assigned: number;
  created: { id: string; slug: string; title: string }[];
  refreshed: string[];
  dissolved: string[];
};

function addFileReference(doc: PageDoc, path: string): void {
  const references = Array.isArray(doc.data.references)
    ? doc.data.references
    : [];
  if (
    references.some(
      (reference) =>
        typeof reference === "object" &&
        reference !== null &&
        (reference as { path?: unknown }).path === path,
    )
  ) {
    return;
  }
  references.push({ kind: "file", path });
  doc.data.references = references;
}

function successorId(
  successor: AreaSuccessor | null,
  newIds: Map<string, string>,
): string | null {
  if (!successor) return null;
  return successor.kind === "existing"
    ? successor.areaId
    : (newIds.get(successor.key) ?? null);
}

/**
 * Apply an already-reviewed Refresh Areas plan in one structural commit.
 * Assign permits a selected subset; re-cluster is deliberately all-or-nothing
 * because a partial partition would create overlapping or missing jurisdiction.
 */
export async function applyAreaRefresh(input: {
  wikiDir: string;
  plan: AreaRefreshPlan;
  names: NamedNewArea[];
  /** Source root: the WikiTarget half Publication resolves the anchor against. */
  cwd: string;
  /** Who applies the reviewed plan (ADR-0059). */
  authority: CallerAuthority;
  git?: GitPort;
  selectedAssignments?: string[];
  selectedNewAreas?: string[];
  now?: Date;
}): Promise<ApplyAreaRefreshResult> {
  const { result, map } = await withStructuralChange(
    {
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      authority: input.authority,
      git: input.git,
      now: input.now,
    },
    (pass) => planAreaRefreshChange(input, pass),
  );
  // The plan is only empty when nothing was selected; there is then no map to
  // return and the caller's own read is already current.
  return { ...result, map: map ?? (await loadOrBuildRoutingMapReadOnly(input.wikiDir)) };
}

export type AreaRefreshAreaSummary = {
  id: string | null;
  title: string;
  documented: number;
  mapped: number;
  total: number;
};

type CommitAreaRefreshResult =
  | { ok: false; reason: "invalid-names"; issues: string[] }
  | { ok: false; reason: "stale-proposal"; message: string }
  /**
   * Publication refused a Page of the pass (ADR-0059: the checkout, the
   * stamp, or Monotone capture), so nothing was written. `message` is the
   * {@link StructuralRefusal}'s, which says what to do.
   */
  | { ok: false; reason: "refused"; message: string }
  | {
      ok: true;
      applied: Omit<ApplyAreaRefreshResult, "map">;
      /** Page count after the commit, for the caller's consolidation marker. */
      pageCount: number;
      beforeUnmapped: number;
      afterUnmapped: number;
      coverage: CoverageReport["totals"];
      areas: AreaRefreshAreaSummary[];
    };

/**
 * Commit a reviewed Refresh Areas proposal: the whole operation, from the
 * names the user edited to the Coverage the wiki ends up with.
 *
 * The sequence is the point. A proposal is a *view over live source*, never authority supplied by the
 * caller, so the plan is rebuilt from a fresh Coverage graph and the caller's
 * token is checked against it before a single Page is written — a source or
 * wiki change since the preview refuses the commit rather than applying a plan
 * to a repository it no longer describes. Titles are validated before that,
 * because a rejected name should cost nothing.
 *
 * The graph built for the token check is then reused to classify the resulting
 * map: wiki-only Area assignments cannot change the file universe or the import
 * edges, so re-reading either would be two expensive reads for one answer.
 */
export async function commitAreaRefresh(input: {
  /** Source root: the WikiTarget half Publication resolves the anchor against. */
  cwd: string;
  wikiDir: string;
  strategy: AreaRefreshStrategy;
  /** The preview token this proposal was reviewed under. */
  token: string;
  names: NamedNewArea[];
  /**
   * Who applies the plan (ADR-0059). Refresh Areas is applied only from the
   * web app, for the person who reviewed it, so that is the default.
   */
  authority?: CallerAuthority;
  git?: GitPort;
  selectedAssignments?: string[];
  selectedNewAreas?: string[];
  now?: Date;
}): Promise<CommitAreaRefreshResult> {
  const issues = validateAreaNames(
    input.names.map((area, id) => ({ id, title: area.title, purpose: area.purpose })),
  );
  if (issues.length > 0) return { ok: false, reason: "invalid-names", issues };

  // The token is checked against a graph read through the same git port the
  // write uses, so a proposal is judged by the repository it will change.
  const graph = await buildCoverageGraph(
    { cwd: input.cwd, wikiDir: input.wikiDir },
    { git: input.git },
  );
  const plan = buildAreaRefreshPlan(graph, input.strategy);
  if (areaRefreshToken(plan) !== input.token) {
    return {
      ok: false,
      reason: "stale-proposal",
      message:
        "The source or wiki changed after this proposal was built. Preview Refresh Areas again.",
    };
  }

  let result: ApplyAreaRefreshResult;
  try {
    result = await applyAreaRefresh({
      wikiDir: input.wikiDir,
      plan,
      names: input.names,
      cwd: input.cwd,
      authority: input.authority ?? "human",
      ...(input.git ? { git: input.git } : {}),
      ...(input.selectedAssignments ? { selectedAssignments: input.selectedAssignments } : {}),
      ...(input.selectedNewAreas ? { selectedNewAreas: input.selectedNewAreas } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  } catch (error) {
    // A refusal is an outcome the reviewer acts on, not an internal error:
    // its message names the remedy, and the pass wrote nothing.
    if (error instanceof StructuralRefusal) {
      return { ok: false, reason: "refused", message: error.message };
    }
    throw error;
  }
  const { map, ...applied } = result;
  const coverage = computeCoverage({
    universe: graph.report.files.map((file) => file.path),
    edges: graph.edges,
    map,
  });
  return {
    ok: true,
    applied,
    pageCount: map.pages.length,
    beforeUnmapped: plan.beforeUnmapped,
    afterUnmapped: coverage.totals.unmapped,
    coverage: coverage.totals,
    areas: coverage.areas.map((area) => ({
      id: area.overview.id,
      title: area.overview.title,
      documented: area.documented,
      mapped: area.mapped,
      total: area.total,
    })),
  };
}

/**
 * Decide the change one Area refresh makes on the pass. The lock, the read,
 * and the commit all belong to {@link withStructuralChange}, so this can
 * never commit against a stale corpus.
 */
async function planAreaRefreshChange(
  input: {
    plan: AreaRefreshPlan;
    names: NamedNewArea[];
    selectedAssignments?: string[];
    selectedNewAreas?: string[];
  },
  pass: StructuralPass,
): Promise<Omit<ApplyAreaRefreshResult, "map">> {
  const byId = new Map(
    pass.docs
      .filter((doc): doc is PageDoc & { id: string } => doc.id !== null)
      .map((doc) => [doc.id, doc]),
  );
  const nameByKey = new Map(input.names.map((area) => [area.key, area]));
  const created: ApplyAreaRefreshResult["created"] = [];
  const refreshed = new Set<string>();
  const dissolved: string[] = [];
  const newIds = new Map<string, string>();

  const selectedNew =
    input.plan.strategy === "recluster"
      ? new Set(input.plan.newAreas.map((area) => area.key))
      : new Set(input.selectedNewAreas ?? input.plan.newAreas.map((area) => area.key));

  for (const area of input.plan.newAreas) {
    if (!selectedNew.has(area.key)) continue;
    const named = nameByKey.get(area.key);
    if (!named) throw new Error(`Missing reviewed name for ${area.key}`);
    const doc = await pass.create({
      title: named.title,
      role: "area",
      purpose: named.purpose,
      files: area.files,
    });
    const id = doc.id as string;
    newIds.set(area.key, id);
    created.push({ id, slug: doc.slug, title: named.title });
  }

  let assigned = 0;
  if (input.plan.strategy === "assign") {
    const selected = new Set(
      input.selectedAssignments ??
        input.plan.assignments.map((assignment) => assignment.path),
    );
    for (const assignment of input.plan.assignments) {
      if (!selected.has(assignment.path)) continue;
      const area = byId.get(assignment.areaId);
      if (!area) throw new Error(`Area ${assignment.areaId} no longer exists`);
      addFileReference(area, assignment.path);
      pass.write(area, { kind: "area-jurisdiction" });
      refreshed.add(assignment.areaId);
      assigned++;
    }
  } else {
    for (const area of input.plan.reclusteredAreas) {
      const doc = byId.get(area.areaId);
      if (!doc) throw new Error(`Area ${area.areaId} no longer exists`);
      doc.data.references = fileReferences(area.files);
      pass.write(doc, { kind: "area-jurisdiction" });
      refreshed.add(area.areaId);
    }

    for (const area of input.plan.dissolvedAreas) {
      const doc = byId.get(area.areaId);
      if (!doc) throw new Error(`Area ${area.areaId} no longer exists`);
      pass.dissolve(doc, successorId(area.successor, newIds));
      dissolved.push(area.areaId);
    }
  }

  return {
    assigned,
    created,
    refreshed: [...refreshed],
    dissolved,
  };
}
