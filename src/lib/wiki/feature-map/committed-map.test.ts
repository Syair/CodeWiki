import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { captureReferenceHashesStrict } from "@/lib/drift/capture";
import { READABLE_COMPONENT_NAMES } from "@/lib/wiki/page/component-vocabulary";
import { compilePageWithComponents } from "@/lib/wiki/page/compile-core";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { pagePath, routingMapPath } from "@/lib/wiki/store/layout";
import { parseRoutingMap, routingMapPageById, type RoutingMap } from "@/lib/wiki/store/routing-map";
import { loadFeatureMap } from "./load";
import type { FeatureMap } from "./schema";

const sourceRoot = resolve(__dirname, "..", "..", "..", "..");
const wikiDir = resolve(sourceRoot, ".codewiki");

async function committedMap(): Promise<FeatureMap> {
  const load = await loadFeatureMap(wikiDir);
  // The whole outcome, so a corrupt map fails with its problems in the diff.
  expect(load).toMatchObject({ status: "ok" });
  if (load.status !== "ok") throw new Error(`no valid Feature map at ${load.path}`);
  return load.map;
}

async function committedRoutingMap(): Promise<RoutingMap> {
  const map = parseRoutingMap(await readFile(routingMapPath(wikiDir), "utf8"));
  if (!map) throw new Error("the committed Routing map does not parse");
  return map;
}

function chartLinks(map: FeatureMap): { ownerPageId: string; chartId: string }[] {
  return map.features.flatMap(({ stateCharts }) =>
    stateCharts.applicability === "applicable"
      ? stateCharts.links.flatMap((link) => (link.state === "linked" ? [link] : []))
      : [],
  );
}

/**
 * The chart ids a Page holds, read the way the reader gets them: compiling the
 * Page runs the State chart gate, and each `<StateChart>` that then renders
 * reports the id of the model it was given.
 */
async function chartIdsOf(source: string): Promise<Set<string>> {
  const ids = new Set<string>();
  type Stub = (props: Record<string, unknown>) => ReactNode;
  const passThrough: Stub = (props) => props.children as ReactNode;
  const recordChart: Stub = (props) => {
    ids.add((props.model as StateChartModel).id);
    return null;
  };
  const components: Record<string, Stub> = {
    ...Object.fromEntries(READABLE_COMPONENT_NAMES.map((name) => [name, passThrough])),
    StateChart: recordChart,
  };
  const { content } = await compilePageWithComponents(source, components);
  renderToStaticMarkup(content);
  return ids;
}

// The sample the Feature map view is built on (COD-222) is written by hand
// until the Map integrator exists, so only these checks keep its links and
// evidence true as Pages and code move. The name carries the corpus phrase so
// that `-t "repo's own committed corpus"` selects it beside the format gate.
describe("the repo's own committed corpus: the Feature map", () => {
  it("loads as a valid Feature map", async () => {
    await committedMap();
  });

  it("links only Pages the Routing map holds", async () => {
    const map = await committedMap();
    const routingMap = await committedRoutingMap();
    const linked = [
      ...map.features.flatMap(({ pages }) =>
        pages.flatMap((link) => (link.state === "linked" ? [link.pageId] : [])),
      ),
      ...chartLinks(map).map((link) => link.ownerPageId),
    ];

    expect(linked.filter((id) => routingMapPageById(routingMap, id) === null)).toEqual([]);
  });

  it("links only State charts that their owner Page holds", async () => {
    const map = await committedMap();
    const routingMap = await committedRoutingMap();
    const heldBySlug = new Map<string, Set<string>>();
    const missing: string[] = [];

    for (const { ownerPageId, chartId } of chartLinks(map)) {
      const owner = routingMapPageById(routingMap, ownerPageId);
      if (!owner) {
        missing.push(`${chartId}: no Page ${ownerPageId}`);
        continue;
      }
      let held = heldBySlug.get(owner.slug);
      if (!held) {
        held = await chartIdsOf(await readFile(pagePath(wikiDir, owner.slug), "utf8"));
        heldBySlug.set(owner.slug, held);
      }
      if (!held.has(chartId)) missing.push(`${chartId}: not a State chart of "${owner.slug}"`);
    }

    expect(missing).toEqual([]);
  }, 60_000);

  it("cites only Map evidence that resolves in the source tree", async () => {
    const map = await committedMap();
    const anchors = new Map<string, ReferenceAnchor>();
    for (const { evidence } of map.features) {
      for (const { reference } of evidence) anchors.set(referenceUnitKey(reference), reference);
    }

    // Strict capture is the resolution the Map integrator will reuse. It
    // refuses a missing file, a symbol that does not resolve or is ambiguous,
    // and a line range out of bounds.
    const carrier = joinPage(
      {
        title: "Map evidence",
        type: "module",
        generated_at_sha: "uncaptured",
        references: [...anchors.values()],
      },
      "",
    );
    expect(await captureReferenceHashesStrict(carrier, sourceRoot)).toMatchObject({ ok: true });
  }, 60_000);
});
