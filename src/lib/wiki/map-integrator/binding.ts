/**
 * Binding: turning a `pending` link of a Feature into a real one, after the
 * publication that made its target has succeeded.
 *
 * The Feature map and the Pages are separate files and are never written
 * together. A Feature is published first with `pending` links, and a link
 * becomes real only once its Page, or its State chart, is on disk. Three
 * publications can make a target: a batch of generated Pages, the retry of
 * one Page of a batch, and a State chart enhancement of a Page that exists.
 * All three end here, in one check.
 *
 * The check trusts nothing the publication reported except where to look. It
 * reads the wiki again: the Project id, the Page at the slug and its id, the
 * content on disk, the State charts the Page really holds, the Feature map and
 * the links the Feature holds. Only when all of it is as expected does it hand
 * the Map integrator one draft, built on the revision it read. The integrator
 * checks every link it adds once more, under the wiki lock.
 *
 * Binding is idempotent. A target that is already bound is left alone before
 * the map revision is even compared, so a repeated callback or a repeated
 * retry writes nothing. A binding that is refused leaves the link `pending`
 * and is recorded, so a person can retry it by itself: no Page is generated
 * again and no Agent is called. A refused binding never removes a Page.
 */

import type { GitPort } from "@/lib/git";
import { sha256Hex } from "@/lib/util/hash";
import { pendingChartId } from "@/lib/wiki/feature-map/brief";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { isValidPageId, type PageId } from "@/lib/wiki/page/id-format";
import { pageIdKey } from "@/lib/wiki/page/page-url";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { forgetBindings, recordFailedBindings, type FailedBinding } from "./binding-store";
import { draftOfMap, type FeatureMapDraft } from "./draft";
import { integrateFeatureMap } from "./integrate";

/** One Feature and the Page a publication wrote for it. */
export type BindingTarget = {
  featureId: string;
  /** The slug the publication reported. Where to look, not proof of anything. */
  slug: string;
  /** The Page id the publication stamped, when it reported one. */
  pageId?: string;
  /**
   * The revision of the Page as the publication left it ({@link pageRevision}).
   * Omitted when a person retries a binding: the Page is then read as it is.
   */
  revision?: string;
  /**
   * Whether the Page itself documents the Feature. False for a State chart
   * enhancement: it adds a chart to a Page, and the Page may be about more.
   */
  linkPage: boolean;
};

/** What a run expects the wiki to still be when it binds. */
export type BindingExpectation = {
  /** The wiki's Project id when the run started; null when it had none. */
  projectId: string | null;
  /**
   * The revision of the Feature map the run started from, or last wrote.
   * Omitted when a person retries a binding against the map as it is.
   */
  mapRevision?: FeatureMapRevision;
};

export type BindingRefusalCode =
  | "forbidden"
  | "project-changed"
  | "map-unavailable"
  | "map-changed"
  | "page-missing"
  | "page-changed"
  | "feature-missing"
  | "chart-missing"
  | "busy"
  | "write-refused";

export type BindingOutcome = { target: BindingTarget } & (
  /** The map now links what the target made. */
  | { state: "bound"; page: boolean; charts: string[] }
  /** Everything the target made was already linked. Nothing was written. */
  | { state: "unchanged" }
  /** The link stays `pending`. Nothing was written. */
  | { state: "refused"; code: BindingRefusalCode; message: string }
);

export type BindingResult = {
  outcomes: BindingOutcome[];
  /** The revision of the map after the binding, for the run to expect next; null when it cannot be read. */
  mapRevision: FeatureMapRevision | null;
};

/** The revision of a Page: a digest of its whole source. */
export function pageRevision(source: string): string {
  return sha256Hex(source);
}

/** What a run that will bind later records when it starts. */
export async function readBindingExpectation(wikiDir: string): Promise<Required<BindingExpectation>> {
  const [project, map] = await Promise.all([readWikiProjectId(wikiDir), readFeatureMap(wikiDir)]);
  return {
    projectId: project.kind === "valid" ? project.id : null,
    // An unreadable map has no revision. The run then expects one no map can
    // have, so its binding is refused and not written over an unknown file.
    mapRevision: map.revision ?? ("unreadable" as FeatureMapRevision),
  };
}

type Change = { page: boolean; charts: string[] };

/**
 * What binding `page` to the Feature would change in `draft`, applied to the
 * draft. An empty change means the map already says it.
 */
function applyTarget(
  draft: FeatureMapDraft["features"][number],
  target: BindingTarget,
  page: LoadedPage & { id: PageId },
  chartIds: readonly string[],
): Change {
  const change: Change = { page: false, charts: [] };

  if (target.linkPage) {
    const linked = draft.pages.some(
      (link) => link.state === "linked" && pageIdKey(link.pageId) === pageIdKey(page.id),
    );
    if (!linked) {
      const link = { state: "linked" as const, pageId: page.id };
      // The Page was proposed for this Feature while it was waiting for one,
      // so it takes the place of the oldest wait. A Feature that was waiting
      // for none gains the Page.
      const waiting = draft.pages.findIndex((entry) => entry.state === "pending");
      if (waiting === -1) draft.pages.push(link);
      else draft.pages[waiting] = link;
      change.page = true;
    }
  }

  if (draft.stateCharts.applicability === "applicable") {
    const links = draft.stateCharts.links;
    links.forEach((link, i) => {
      if (link.state !== "pending") return;
      const chartId = pendingChartId(link.description);
      if (!chartIds.includes(chartId)) return;
      const held = links.some(
        (other) =>
          other.state === "linked" &&
          other.chartId === chartId &&
          pageIdKey(other.ownerPageId) === pageIdKey(page.id),
      );
      // A chart the Feature already links answers the wait: one link, not two.
      if (held) return;
      links[i] = { state: "linked", ownerPageId: page.id, chartId };
      change.charts.push(chartId);
    });
  }
  return change;
}

/** Whether the Feature already links a State chart of `page`. */
function linksChartOf(feature: FeatureMapDraft["features"][number], pageId: string): boolean {
  return (
    feature.stateCharts.applicability === "applicable" &&
    feature.stateCharts.links.some(
      (link) => link.state === "linked" && pageIdKey(link.ownerPageId) === pageIdKey(pageId),
    )
  );
}

function refusal(target: BindingTarget, code: BindingRefusalCode, message: string): BindingOutcome {
  return { target, state: "refused", code, message };
}

const KEPT = "The link stays pending, and the Page is as it was published.";

export type BindInput = {
  cwd: string;
  wikiDir: string;
  /** Who the binding acts for. Required, as for every map write. */
  authority: CallerAuthority;
  expectation: BindingExpectation;
  targets: readonly BindingTarget[];
  git?: GitPort;
  now?: () => Date;
};

/**
 * Bind every target whose publication held, in one Map integrator write, and
 * record the ones that were refused so each can be retried by itself.
 */
export async function bindPublished(input: BindInput): Promise<BindingResult> {
  const result = await bind(input);
  // Best effort on both sides: the record is how a person finds a binding to
  // retry, and losing it must not turn a binding that held into a failure.
  const failed = result.outcomes.flatMap((outcome) =>
    outcome.state === "refused"
      ? [{ ...outcome.target, projectId: input.expectation.projectId, code: outcome.code, message: outcome.message }]
      : [],
  );
  const settled = result.outcomes.flatMap((outcome) => (outcome.state === "refused" ? [] : [outcome.target]));
  await forgetBindings(input.wikiDir, settled).catch(() => {});
  await recordFailedBindings(input.wikiDir, failed, input.now?.() ?? new Date()).catch(() => {});
  return result;
}

async function bind(input: BindInput): Promise<BindingResult> {
  const { wikiDir, targets, expectation } = input;
  if (targets.length === 0) return { outcomes: [], mapRevision: (await readFeatureMap(wikiDir)).revision };

  const read = await readFeatureMap(wikiDir);
  const all = (code: BindingRefusalCode, message: string): BindingResult => ({
    outcomes: targets.map((target) => refusal(target, code, message)),
    mapRevision: read.revision,
  });

  if (!mayWriteFeatureMap(input.authority)) return all("forbidden", FEATURE_MAP_FORBIDDEN);

  const project = await readWikiProjectId(wikiDir);
  const projectId = project.kind === "valid" ? project.id : null;
  if ((project.kind !== "valid" && project.kind !== "absent") || projectId !== expectation.projectId) {
    return all(
      "project-changed",
      `This wiki no longer has the Project id the run was started for. Nothing was bound. ${KEPT}`,
    );
  }

  if (read.load.status !== "ok" || read.revision === null) {
    return all(
      "map-unavailable",
      `The Feature map at ${read.load.path} cannot be read (${read.load.status}). Nothing was bound. ${KEPT}`,
    );
  }
  const map: FeatureMap = read.load.map;
  const revision = read.revision;

  const pages = new Map<string, LoadedPage>();
  for (const page of await loadWikiPages(wikiDir)) pages.set(page.slug, page);
  // One compile per Page, however many Features wait for a chart of it.
  const charts = new Map<string, Promise<string[]>>();
  const chartsOf = (page: LoadedPage) => {
    let held = charts.get(page.slug);
    if (!held) {
      held = checkPageRenderability(page.source).then((check) =>
        check.ok ? check.stateCharts.map((chart) => chart.id) : [],
      );
      charts.set(page.slug, held);
    }
    return held;
  };

  const draft = draftOfMap(map);
  const outcomes: BindingOutcome[] = [];
  const writes: { index: number; target: BindingTarget; change: Change }[] = [];

  for (const target of targets) {
    const index = outcomes.length;
    const page = pages.get(target.slug);
    const id = page?.id ?? null;
    if (!page || id === null || !isValidPageId(id)) {
      outcomes.push(
        refusal(
          target,
          "page-missing",
          `No Page is on disk at "${target.slug}", so there is nothing to link. Nothing was bound.`,
        ),
      );
      continue;
    }
    if (target.pageId !== undefined && pageIdKey(target.pageId) !== pageIdKey(id)) {
      outcomes.push(
        refusal(
          target,
          "page-changed",
          `The Page at "${target.slug}" is not the one that was published (found ${id}, expected ${target.pageId}). ${KEPT}`,
        ),
      );
      continue;
    }
    const feature = draft.features.find(
      (entry) => entry.ref.kind === "existing" && entry.ref.featureId === target.featureId,
    );
    if (!feature) {
      outcomes.push(
        refusal(
          target,
          "feature-missing",
          `${target.featureId} is not a Feature of this map: it was removed, or never was one. ${KEPT}`,
        ),
      );
      continue;
    }

    const held = await chartsOf(page);
    const change = applyTarget(feature, target, { ...page, id }, held);
    if (!change.page && change.charts.length === 0) {
      // Already bound, or a chart-only target with no chart to bind.
      if (target.linkPage || linksChartOf(feature, id)) {
        outcomes.push({ target, state: "unchanged" });
      } else {
        outcomes.push(
          refusal(
            target,
            "chart-missing",
            `The Page at "${target.slug}" holds no State chart this Feature is waiting for. ${KEPT}`,
          ),
        );
      }
      continue;
    }

    // From here the target needs a write, so the Page and the map must be the
    // ones the run expects. An already-bound target never reaches this.
    if (target.revision !== undefined && pageRevision(page.source) !== target.revision) {
      outcomes.push(
        refusal(
          target,
          "page-changed",
          `The Page at "${target.slug}" changed after it was published. Nothing was bound. ${KEPT}`,
        ),
      );
      continue;
    }
    if (expectation.mapRevision !== undefined && expectation.mapRevision !== revision) {
      outcomes.push(
        refusal(
          target,
          "map-changed",
          `The Feature map changed since this run started. Nothing was bound, and nothing was merged. ${KEPT}`,
        ),
      );
      continue;
    }
    outcomes.push({ target, state: "bound", ...change });
    writes.push({ index, target, change });
  }

  if (writes.length === 0) return { outcomes, mapRevision: revision };

  // Rebuild the draft from the targets that passed: one refused above must
  // not leave its change in what is written.
  const written = draftOfMap(map);
  for (const { target } of writes) {
    const page = pages.get(target.slug)!;
    const feature = written.features.find(
      (entry) => entry.ref.kind === "existing" && entry.ref.featureId === target.featureId,
    )!;
    applyTarget(feature, target, { ...page, id: page.id as PageId }, await chartsOf(page));
  }

  const write = await integrateFeatureMap({
    cwd: input.cwd,
    wikiDir,
    authority: input.authority,
    baseRevision: revision,
    draft: written,
    ...(input.git ? { git: input.git } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (write.ok) return { outcomes, mapRevision: write.revision };

  const code: BindingRefusalCode =
    write.code === "revision-conflict"
      ? "map-changed"
      : write.code === "busy" || write.code === "forbidden"
        ? write.code
        : "write-refused";
  for (const { index, target } of writes) {
    outcomes[index] = refusal(target, code, `${write.message} ${KEPT}`);
  }
  return { outcomes, mapRevision: (await readFeatureMap(wikiDir)).revision };
}

/**
 * Retry one recorded binding by itself: read the wiki as it is now and bind.
 * No Page is generated and no Agent is called. The Project id the failed run
 * expected still holds; the map and the Page are taken as they are, since the
 * person retrying has seen why the binding was refused.
 */
export async function retryBinding(input: {
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  failed: FailedBinding;
  git?: GitPort;
  now?: () => Date;
}): Promise<BindingOutcome> {
  const { failed } = input;
  const result = await bindPublished({
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    authority: input.authority,
    expectation: { projectId: failed.projectId },
    targets: [
      {
        featureId: failed.featureId,
        slug: failed.slug,
        ...(failed.pageId ? { pageId: failed.pageId } : {}),
        linkPage: failed.linkPage,
      },
    ],
    ...(input.git ? { git: input.git } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  return result.outcomes[0];
}
