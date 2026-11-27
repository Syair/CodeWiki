/**
 * Successor binding: pointing a Feature's link at the Page a structural change
 * folded its Page into.
 *
 * A Consolidation merge (or a Category pass, or Refresh Areas) rewrites the
 * CrossLinks between Pages and records where the dissolved Page went
 * (page-successors.ts); it never writes the Feature map, so a Feature's link
 * keeps the gone id until a person binds it here. Nothing is inferred: the
 * successor is the one the wiki recorded, followed to a Page on disk, and a
 * Page deleted with no successor has nothing to bind to. A State chart link
 * moves only when the successor holds a chart of the same id.
 *
 * The binding reads everything again (the map, the Pages, the record), shows
 * the reviewer the successor it found and the map revision it read, and
 * writes only against that revision, through the Map integrator. It is
 * idempotent: a link already bound to the successor is left alone, before
 * the revision is compared.
 */

import type { GitPort } from "@/lib/git";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import { isValidPageId, type PageId } from "@/lib/wiki/page/id-format";
import { indexPagesById, pageById, pageIdKey } from "@/lib/wiki/page/page-url";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";
import { liveSuccessor, readPageSuccessors } from "@/lib/wiki/store/page-successors";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { draftOfMap, type FeatureMapDraft } from "./draft";
import { integrateFeatureMap } from "./integrate";

/** The link to bind, as the Feature map names it. */
export type SuccessorLink =
  | { kind: "page"; pageId: string }
  | { kind: "chart"; ownerPageId: string; chartId: string };

export type SuccessorBindingRefusal = {
  ok: false;
  code:
    | "forbidden"
    /** No such Feature, or it does not link this. */
    | "not-found"
    /** The linked Page is on disk, the wiki recorded no successor, or the successor holds no such chart. */
    | "conflict"
    | "revision-conflict"
    | "busy"
    | "write-refused";
  message: string;
};

/** The successor as the review names it. */
export type SuccessorPage = { pageId: PageId; title: string };

export type SuccessorBindingPreview =
  | { ok: true; state: "bind"; revision: FeatureMapRevision; successor: SuccessorPage }
  /** The Feature already links the successor in place of the gone Page. */
  | { ok: true; state: "unchanged"; successor: SuccessorPage };

export type SuccessorBindingResult =
  | { ok: true; state: "bound"; revision: FeatureMapRevision; successor: SuccessorPage }
  | { ok: true; state: "unchanged"; successor: SuccessorPage }
  | SuccessorBindingRefusal;

type SuccessorBindingInput = {
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  featureId: string;
  link: SuccessorLink;
  git?: GitPort;
};

const refuse = (code: SuccessorBindingRefusal["code"], message: string): SuccessorBindingRefusal => ({
  ok: false,
  code,
  message,
});

type Planned =
  | { ok: true; state: "bind"; revision: FeatureMapRevision; successor: SuccessorPage; draft: FeatureMapDraft }
  | { ok: true; state: "unchanged"; successor: SuccessorPage };

function titleOf(page: LoadedPage): string {
  return page.frontmatter?.title ?? parseFrontmatterScalars(page.source).title ?? page.slug;
}

function sameId(a: string, b: string): boolean {
  return pageIdKey(a) === pageIdKey(b);
}

/** Read the wiki now and decide the binding; nothing is written. */
async function plan(input: SuccessorBindingInput): Promise<Planned | SuccessorBindingRefusal> {
  if (!mayWriteFeatureMap(input.authority)) return refuse("forbidden", FEATURE_MAP_FORBIDDEN);
  const { link } = input;
  const goneId = link.kind === "page" ? link.pageId : link.ownerPageId;
  if (!isValidPageId(goneId)) return refuse("not-found", `${JSON.stringify(goneId)} is not a Page id.`);

  const read = await readFeatureMap(input.wikiDir);
  if (read.load.status !== "ok" || read.revision === null) {
    return refuse("conflict", "This wiki has no Feature map that can be read.");
  }
  const { map } = read.load;
  const feature = findFeature(map, input.featureId as FeatureId);
  if (!feature) return refuse("not-found", `The Feature map holds no Feature ${input.featureId}.`);

  const [pages, successors] = await Promise.all([loadWikiPages(input.wikiDir), readPageSuccessors(input.wikiDir)]);
  const index = indexPagesById(pages);
  if (pageById(index, goneId)) {
    return refuse("conflict", `Page ${goneId} is in this wiki, so its link needs no successor.`);
  }
  const successorId = liveSuccessor(successors, goneId, (id) => pageById(index, id) !== null);
  if (!successorId) {
    return refuse(
      "conflict",
      `This wiki recorded no Page that took the place of ${goneId}, so its link reads as missing and has nothing to be bound to.`,
    );
  }
  const successorPage = pageById(index, successorId)!;
  const successor = { pageId: successorId, title: titleOf(successorPage) };

  const draft = draftOfMap(map);
  const entry = draft.features.find((candidate) => candidate.ref.kind === "existing" && candidate.ref.featureId === feature.featureId)!;

  if (link.kind === "page") {
    const at = entry.pages.findIndex((page) => page.state === "linked" && sameId(page.pageId, goneId));
    const holdsSuccessor = entry.pages.some((page) => page.state === "linked" && sameId(page.pageId, successorId));
    if (at < 0) {
      if (holdsSuccessor) return { ok: true, state: "unchanged", successor };
      return refuse("not-found", `"${feature.name}" links no Page ${goneId}.`);
    }
    // A Feature that already links the successor keeps that one link.
    if (holdsSuccessor) entry.pages.splice(at, 1);
    else entry.pages[at] = { state: "linked", pageId: successorId };
  } else {
    const charts = entry.stateCharts.applicability === "applicable" ? entry.stateCharts.links : [];
    const isChart = (ownerPageId: string) => (candidate: (typeof charts)[number]) =>
      candidate.state === "linked" && sameId(candidate.ownerPageId, ownerPageId) && candidate.chartId === link.chartId;
    const at = charts.findIndex(isChart(goneId));
    const holdsSuccessor = charts.some(isChart(successorId));
    if (at < 0) {
      if (holdsSuccessor) return { ok: true, state: "unchanged", successor };
      return refuse("not-found", `"${feature.name}" links no State chart ${link.chartId} of Page ${goneId}.`);
    }
    const check = await checkPageRenderability(successorPage.source);
    if (!check.ok || !check.stateCharts.some((chart) => chart.id === link.chartId)) {
      return refuse(
        "conflict",
        `“${successor.title}” holds no State chart ${link.chartId}, so the chart link has nothing to be bound to.`,
      );
    }
    if (holdsSuccessor) charts.splice(at, 1);
    else charts[at] = { state: "linked", ownerPageId: successorId, chartId: link.chartId };
  }
  return { ok: true, state: "bind", revision: read.revision, successor, draft };
}

/** What the binding would write, for the review: the successor and the map revision it was read at. */
export async function previewSuccessorBinding(input: SuccessorBindingInput): Promise<SuccessorBindingPreview | SuccessorBindingRefusal> {
  const planned = await plan(input);
  if (!planned.ok || planned.state === "unchanged") return planned;
  return { ok: true, state: "bind", revision: planned.revision, successor: planned.successor };
}

/**
 * Bind the link to the successor, only while the map is still the revision
 * the review was shown. A link already bound is left alone, whatever the
 * revision.
 */
export async function applySuccessorBinding(
  input: SuccessorBindingInput & { seenRevision: string; now?: () => Date },
): Promise<SuccessorBindingResult> {
  const planned = await plan(input);
  if (!planned.ok || planned.state === "unchanged") return planned;
  if (planned.revision !== input.seenRevision) {
    return refuse(
      "revision-conflict",
      "The Feature map changed after this binding was shown. Nothing was written. Review it again against the map as it is now.",
    );
  }
  const written = await integrateFeatureMap({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    authority: input.authority,
    baseRevision: planned.revision,
    draft: planned.draft,
    ...(input.git ? { git: input.git } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (!written.ok) {
    const code = written.code === "forbidden" || written.code === "busy" || written.code === "revision-conflict"
      ? written.code
      : "write-refused";
    return refuse(code, written.message);
  }
  return { ok: true, state: "bound", revision: written.revision, successor: planned.successor };
}
