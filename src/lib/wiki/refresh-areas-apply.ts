import { join } from "node:path";
import { loadPageDocs, type PageDoc } from "./wiki-pages";
import { commitStructuralChange } from "./commit";
import { newPageId } from "./id";
import { slugify } from "./slug";
import { isValidSlug } from "./read";
import {
  rewriteCrossLinkId,
  unwrapCrossLinkId,
} from "./crosslinks";
import type {
  AreaRefreshPlan,
  AreaSuccessor,
} from "./refresh-areas";
import type { NamedNewArea } from "./refresh-areas-service";
import type { RoutingMap } from "./routing-map";
import { withWikiWrite } from "./expand-lock";

export type ApplyAreaRefreshResult = {
  map: RoutingMap;
  assigned: number;
  created: { id: string; slug: string; title: string }[];
  refreshed: string[];
  dissolved: string[];
};

function uniqueSlug(title: string, taken: Set<string>): string {
  const base = slugify(title);
  let slug = base;
  let suffix = 2;
  while (!isValidSlug(slug) || taken.has(slug)) slug = `${base}-${suffix++}`;
  taken.add(slug);
  return slug;
}

function fileReferences(files: readonly string[]): { kind: "file"; path: string }[] {
  return [...new Set(files)]
    .sort()
    .map((path) => ({ kind: "file" as const, path }));
}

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

function newAreaDoc(input: {
  wikiDir: string;
  area: NamedNewArea;
  slug: string;
  id: string;
  sha: string;
  now: Date;
}): PageDoc {
  return {
    id: input.id,
    slug: input.slug,
    path: join(input.wikiDir, `${input.slug}.mdx`),
    data: {
      id: input.id,
      title: input.area.title,
      type: "overview",
      role: "area",
      provenance: "outline",
      purpose: input.area.purpose,
      generated_at_sha: input.sha,
      generated_at: input.now.toISOString(),
      references: fileReferences(input.area.files),
    },
    body: `${input.area.purpose.trim()}\n`,
  };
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
  sha: string;
  selectedAssignments?: string[];
  selectedNewAreas?: string[];
  now?: Date;
}): Promise<ApplyAreaRefreshResult> {
  return withWikiWrite(input.wikiDir, () => applyAreaRefreshUnlocked(input));
}

/** Private raw apply. The wrapper holds the wiki lock from corpus read onward. */
async function applyAreaRefreshUnlocked(input: {
  wikiDir: string;
  plan: AreaRefreshPlan;
  names: NamedNewArea[];
  sha: string;
  selectedAssignments?: string[];
  selectedNewAreas?: string[];
  now?: Date;
}): Promise<ApplyAreaRefreshResult> {
  const docs = await loadPageDocs(input.wikiDir);
  const byId = new Map(
    docs
      .filter((doc): doc is PageDoc & { id: string } => doc.id !== null)
      .map((doc) => [doc.id, doc]),
  );
  const nameByKey = new Map(input.names.map((area) => [area.key, area]));
  const taken = new Set(docs.map((doc) => doc.slug));
  const now = input.now ?? new Date();
  const changed = new Set<PageDoc>();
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
    const id = newPageId(now.getTime());
    const slug = uniqueSlug(named.title, taken);
    const doc = newAreaDoc({
      wikiDir: input.wikiDir,
      area: { ...named, files: area.files },
      slug,
      id,
      sha: input.sha,
      now,
    });
    newIds.set(area.key, id);
    changed.add(doc);
    created.push({ id, slug, title: named.title });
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
      changed.add(area);
      refreshed.add(assignment.areaId);
      assigned++;
    }
  } else {
    for (const area of input.plan.reclusteredAreas) {
      const doc = byId.get(area.areaId);
      if (!doc) throw new Error(`Area ${area.areaId} no longer exists`);
      doc.data.references = fileReferences(area.files);
      changed.add(doc);
      refreshed.add(area.areaId);
    }

    const deletedIds = new Set(
      input.plan.dissolvedAreas.map((area) => area.areaId),
    );
    for (const area of input.plan.dissolvedAreas) {
      const doc = byId.get(area.areaId);
      if (!doc) throw new Error(`Area ${area.areaId} no longer exists`);
      const nextId = successorId(area.successor, newIds);
      for (const candidate of docs) {
        if (deletedIds.has(candidate.id ?? "")) continue;
        const rewritten = nextId
          ? rewriteCrossLinkId(candidate.body, area.areaId, nextId)
          : unwrapCrossLinkId(candidate.body, area.areaId);
        const count =
          "rewritten" in rewritten ? rewritten.rewritten : rewritten.removed;
        if (count > 0) {
          candidate.body = rewritten.body;
          changed.add(candidate);
        }
        if (candidate.data.parent === area.areaId) {
          if (nextId) candidate.data.parent = nextId;
          else delete candidate.data.parent;
          changed.add(candidate);
        }
      }
      dissolved.push(area.areaId);
    }
  }

  const deleteSlugs =
    input.plan.strategy === "recluster"
      ? input.plan.dissolvedAreas
          .map((area) => byId.get(area.areaId)?.slug)
          .filter((slug): slug is string => !!slug)
      : [];
  const deleted = new Set(deleteSlugs);
  const map = await commitStructuralChange(input.wikiDir, {
    write: [...changed].filter((doc) => !deleted.has(doc.slug)),
    delete: deleteSlugs,
  });
  return {
    map,
    assigned,
    created,
    refreshed: [...refreshed],
    dissolved,
  };
}
