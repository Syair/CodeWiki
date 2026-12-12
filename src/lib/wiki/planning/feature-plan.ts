/**
 * A reader can reuse a Page or take one pending Feature into review. Derive
 * both choices from disk. A link or POST cannot supply the topic, evidence,
 * Page path, expected revision or Feature name used by either operation.
 */
import { normalizedTitle, titleMatcher } from "@/lib/wiki/search/title-match";
import { sha256Hex } from "@/lib/util/hash";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { pageRevision } from "@/lib/wiki/map-integrator/binding";
import { isValidPageId } from "@/lib/wiki/page/id-format";
import { pageIdKey } from "@/lib/wiki/page/page-url";
import { referenceDisplayLabel, roleOf } from "@/lib/wiki/page/schema";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import { featureWikiUrl, pageWikiUrl } from "@/lib/wiki/placement/reader-url";
import { listPagesWithFrontmatter, loadWikiPages } from "@/lib/wiki/store/wiki-pages";
import { MAX_CANDIDATE_REFERENCES, MAX_PROPOSED_TITLE_CHARS } from "./planning-contract";
import { ProposedPageSchema } from "./outline-schema";

export type FeaturePlanRequest = { featureId: string; token: string } & (
  | { mode: "review"; title?: string }
  | { mode: "reuse"; pageId: string }
);

export type FeaturePlan = {
  featureId: string;
  name: string;
  goal: string;
  boundary: string;
  task: string;
  evidence: string[];
  href: string;
  token: string;
  pageCount: number;
  title: string;
  canRename: boolean;
  candidates: { id: string; title: string; href: string; exact: boolean; near: boolean; sharedFiles: number }[];
  blocked: string | null;
  complete: boolean;
};

export async function readFeaturePlan(wikiDir: string, featureId: string) {
  const [{ load, revision }, project, pages] = await Promise.all([
    readFeatureMap(wikiDir), readWikiProjectId(wikiDir), loadWikiPages(wikiDir),
  ]);
  if (load.status !== "ok" || !revision || (project.kind !== "valid" && project.kind !== "absent")) return null;
  const feature = load.map.features.find(f => f.featureId === featureId);
  if (!feature) return null;
  const expectation = { projectId: project.kind === "valid" ? project.id : null, mapRevision: revision };
  const current = await listPagesWithFrontmatter(wikiDir, pages);
  const files = new Set(feature.evidence.map(e => e.reference.path));
  // The integrator fills the first pending link, so only offer that task.
  const task = feature.pages.find(link => link.state === "pending")?.description;
  const linked = new Set(feature.pages.flatMap(link => link.state === "linked" ? [pageIdKey(link.pageId)] : []));
  const complete = !task && linked.size > 0;
  const title = (linked.size > 0 && task ? task : feature.name).slice(0, MAX_PROPOSED_TITLE_CHARS);
  const match = titleMatcher(title);
  const counts = new Map<string, number>();
  for (const { id } of pages) {
    if (id) counts.set(pageIdKey(id), (counts.get(pageIdKey(id)) ?? 0) + 1);
  }
  const candidates = pages.flatMap(({ id, slug, frontmatter: fm, source }) => {
    if (!fm || !id || !isValidPageId(id) || counts.get(pageIdKey(id)) !== 1 ||
      linked.has(pageIdKey(id)) || roleOf(fm) === "category") return [];
    const shared = new Set(fm.references?.map(r => r.path).filter(path => files.has(path)));
    const { exact, near } = match(fm.title);
    return [{
      id, slug, revision: pageRevision(source), title: fm.title,
      href: pageWikiUrl({ id, title: fm.title }, { returnTo: feature.featureId }),
      exact, near, sharedFiles: shared.size,
    }];
  }).sort((a, b) => Number(b.exact) - Number(a.exact) || Number(b.near) - Number(a.near) || b.sharedFiles - a.sharedFiles ||
    a.title.localeCompare(b.title) || a.id.localeCompare(b.id));

  const parsed = ProposedPageSchema.safeParse({
    title, type: "flow", features: [featureId],
    purpose: feature.userGoal,
    topic: [task, feature.userGoal, feature.expectedOutcome, feature.boundary].filter(Boolean).join("\n"),
    candidate_references: feature.evidence.slice(0, MAX_CANDIDATE_REFERENCES).map(e => e.reference),
  });
  function titleConflict(proposed: string): string | null {
    const name = normalizedTitle(proposed);
    const collisions = current.filter((page) => normalizedTitle(page.title) === name);
    if (!collisions.length) return null;
    if (candidates.some((page) => normalizedTitle(page.title) === name)) {
      return "A Page already has this title. Review it before linking or choose a different title.";
    }
    if (collisions.some((page) => page.role === "category")) {
      return "A Category already has this title. It cannot be linked as a Page. Choose a different title.";
    }
    return "This title is taken by a Page that cannot be linked to this Feature. Choose a different title.";
  }
  const collision = titleConflict(title);
  const prerequisite = complete ? "This Feature has no pending Pages." :
    !current.length ? "Build the initial wiki first." :
    !parsed.success ? "This Feature exceeds the proposal limits. Shorten the Feature or reuse a Page." : null;
  const blocked = prerequisite ?? collision;
  // A replacement Page under a stable title or id must also invalidate the
  // reuse decision. Only the opaque token crosses the reader boundary.
  const token = sha256Hex(JSON.stringify([featureId, expectation, candidates, blocked]));
  const plan: FeaturePlan = {
    featureId, name: feature.name, goal: feature.userGoal, boundary: feature.boundary,
    task: task ?? feature.userGoal, href: featureWikiUrl(feature), pageCount: current.length,
    evidence: feature.evidence.map(e => referenceDisplayLabel(e.reference)),
    token, complete, blocked, title, canRename: !prerequisite && !!collision,
    candidates: candidates.map(({ id, title, href, exact, near, sharedFiles }) => ({ id, title, href, exact, near, sharedFiles })),
  };
  return {
    plan, current, candidates, titleConflict, expectation,
    map: load.map, draft: parsed.success ? parsed.data : null,
  };
}

export async function describeFeaturePlan(wikiDir: string, featureId: string): Promise<FeaturePlan | null> {
  return (await readFeaturePlan(wikiDir, featureId))?.plan ?? null;
}
