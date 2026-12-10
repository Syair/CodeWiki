import { readFileSync, statSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject, getCurrentProject, setCurrentProject } from "@/lib/projects/registry";
import type { FeatureDomainId, FeatureId } from "@/lib/wiki/feature-map/id";
import type { PageId } from "@/lib/wiki/page/id-format";
import { canonicalPageUrl, consolidateUrl, planUrl } from "@/lib/wiki/page/page-url";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { STATIC_WIKI_ROUTE_SLUGS } from "@/lib/wiki/store/static-routes";
import { resolveRegisteredProjectId } from "@/lib/wiki/workspace/project-checkouts";
import { scratchDir } from "@/test/scratch-dir";
import type { ProjectId } from "./policy";
import {
  featureMapUrl,
  featureMapWikiUrl,
  featureUrl,
  featureWikiUrl,
  inProject,
  pageWikiUrl,
  parseFeatureSegment,
  parseProjectSegment,
  parseReaderUrl,
  readChartFocus,
  readerPageUrl,
  overviewFeatureWikiUrl,
  readFeatureMapPlace,
  readReturnContext,
  scopedWikiUrl,
  splitProjectPath,
  stateChartUrl,
  stateChartWikiUrl,
  type ReaderUrl,
} from "./reader-url";

const PROJECT = "01KVVYDKKCYH7BVQH2V7XA6S04" as ProjectId;
const OTHER_PROJECT = "01J0000000000000000000ABCD" as ProjectId;
const PAGE = "01KVVYDKKCYH7BVQH2V7XA6S05" as PageId;
const FEATURE = "01KVVYDKKCYH7BVQH2V7XA6S06" as FeatureId;
const page = { id: PAGE, title: "Code Graph Architecture" };
const feature = { featureId: FEATURE, name: "Repair a drifted Page" };

/** Parse a URL the way a request arrives: its encoded path, and its query. */
function parse(url: string): ReaderUrl {
  const { pathname, searchParams } = new URL(url, "http://reader.test");
  return parseReaderUrl(pathname, searchParams);
}

const canonical = (target: object, projectId = PROJECT) => ({ kind: "canonical", projectId, target });

describe("the project a path names", () => {
  it("splits a canonical path into its project and the project-relative path, whatever the target", () => {
    expect(splitProjectPath(`/p/${PROJECT}/wiki/plan`)).toEqual({
      projectId: PROJECT,
      wikiPath: "/wiki/plan",
    });
    // Looser than parseReaderUrl: a route that does not exist still has a project.
    expect(splitProjectPath(`/p/${PROJECT}/wiki/no/such/route`)).toEqual({
      projectId: PROJECT,
      wikiPath: "/wiki/no/such/route",
    });
    expect(splitProjectPath(`/p/${PROJECT}/wiki`)).toEqual({ projectId: PROJECT, wikiPath: "/wiki" });
  });

  it("folds the case of the project segment, as a Page id in a URL is folded", () => {
    expect(splitProjectPath(`/p/${PROJECT.toLowerCase()}/wiki/plan`).projectId).toBe(PROJECT);
    expect(parseProjectSegment(PROJECT.toLowerCase())).toBe(PROJECT);
  });

  it("names no project for a legacy path, another route, or a segment that is no id", () => {
    for (const path of ["/wiki/plan", "/", "/api/drift", "/p/nonsense/wiki/plan", `/p/${PROJECT}/other`]) {
      expect(splitProjectPath(path)).toEqual({ projectId: null, wikiPath: path });
    }
    expect(parseProjectSegment("nonsense")).toBeNull();
    expect(parseProjectSegment("%")).toBeNull();
  });

  it("prefixes a link for a project that has an id and leaves it alone for one that has none", () => {
    expect(scopedWikiUrl(PROJECT, "/wiki/plan?scope=coverage")).toBe(
      `/p/${PROJECT}/wiki/plan?scope=coverage`,
    );
    expect(scopedWikiUrl(null, "/wiki/plan?scope=coverage")).toBe("/wiki/plan?scope=coverage");
  });
});
const NOT_CANONICAL = { kind: "not-canonical" };
const LEGACY = { kind: "legacy" };

describe("canonical reader URLs", () => {
  it("names a Page under its project", () => {
    const url = readerPageUrl(PROJECT, page);

    expect(url).toBe(`/p/${PROJECT}/wiki/code-graph-architecture--${PAGE}`);
    expect(parse(url)).toEqual(
      canonical({ kind: "page", pageId: PAGE, section: null, returnTo: null }),
    );
  });

  it("names a section of a Page by its heading text", () => {
    const section = "Why it's fast & safe: 100% #1?";
    const url = readerPageUrl(PROJECT, page, { section });

    expect(url.startsWith(`${readerPageUrl(PROJECT, page)}?h=`)).toBe(true);
    expect(parse(url)).toEqual(
      canonical({ kind: "page", pageId: PAGE, section, returnTo: null }),
    );
  });

  it("names the Feature map", () => {
    const url = featureMapUrl(PROJECT);

    expect(url).toBe(`/p/${PROJECT}/wiki/features`);
    expect(parse(url)).toEqual(canonical({ kind: "feature-map" }));
  });

  it("names a Feature", () => {
    const url = featureUrl(PROJECT, feature);

    expect(url).toBe(`/p/${PROJECT}/wiki/features/repair-a-drifted-page--${FEATURE}`);
    expect(parse(url)).toEqual(canonical({ kind: "feature", featureId: FEATURE }));
  });

  it("names a State chart of its owner Page", () => {
    const url = stateChartUrl(PROJECT, page, "sign-in");

    expect(url).toBe(`${readerPageUrl(PROJECT, page)}/chart/sign-in`);
    expect(parse(url)).toEqual(
      canonical({
        kind: "state-chart",
        pageId: PAGE,
        chartId: "sign-in",
        focus: null,
        returnTo: null,
      }),
    );
  });

  it.each(["sign-in", "step-2", "a"])(
    "carries %j as a chart, a state and a transition",
    (id) => {
      for (const kind of ["state", "transition"] as const) {
        const url = stateChartUrl(PROJECT, page, id, { focus: { kind, id } });

        expect(parse(url)).toEqual(
          canonical({
            kind: "state-chart",
            pageId: PAGE,
            chartId: id,
            focus: { kind, id },
            returnTo: null,
          }),
        );
      }
    },
  );

  it.each(["checkout flow/v2", "a?b#c&d=e", "100%", "état-initial", "...", "Sign-In", "a--b", ""])(
    "refuses %j, which no State chart could hold as an id",
    (id) => {
      expect(() => stateChartUrl(PROJECT, page, id)).toThrow(/chart id/);
      expect(() =>
        stateChartUrl(PROJECT, page, "sign-in", { focus: { kind: "state", id } }),
      ).toThrow(/state id/);

      const chart = stateChartUrl(PROJECT, page, "sign-in");
      const handWritten = chart.replace(/sign-in$/, encodeURIComponent(id));
      expect(parse(handWritten).kind).toBe("not-canonical");

      // The query is lenient: a focus no chart could hold reads as no focus.
      expect(parse(`${chart}?state=${encodeURIComponent(id)}`)).toEqual(
        canonical({
          kind: "state-chart",
          pageId: PAGE,
          chartId: "sign-in",
          focus: null,
          returnTo: null,
        }),
      );
    },
  );

  it("carries the Feature a reader came from on a Page and on a State chart", () => {
    expect(parse(readerPageUrl(PROJECT, page, { section: "Details", returnTo: FEATURE }))).toEqual(
      canonical({ kind: "page", pageId: PAGE, section: "Details", returnTo: FEATURE }),
    );
    expect(
      parse(
        stateChartUrl(PROJECT, page, "sign-in", {
          focus: { kind: "transition", id: "submit" },
          returnTo: FEATURE,
        }),
      ),
    ).toEqual(
      canonical({
        kind: "state-chart",
        pageId: PAGE,
        chartId: "sign-in",
        focus: { kind: "transition", id: "submit" },
        returnTo: FEATURE,
      }),
    );
  });

  it("names an application route under its project", () => {
    for (const route of STATIC_WIKI_ROUTE_SLUGS) {
      // The Feature map is a route too, and a target of its own.
      if (route === "features") continue;
      expect(parse(inProject(PROJECT, `/wiki/${route}`))).toEqual(
        canonical({ kind: "static-route", route }),
      );
    }
  });

  it("reads the search params a Next page receives, taking the first of a repeated one", () => {
    const { pathname } = new URL(stateChartUrl(PROJECT, page, "sign-in"), "http://reader.test");

    expect(
      parseReaderUrl(pathname, { state: ["idle", "busy"], feature: FEATURE, other: undefined }),
    ).toEqual(
      canonical({
        kind: "state-chart",
        pageId: PAGE,
        chartId: "sign-in",
        focus: { kind: "state", id: "idle" },
        returnTo: FEATURE,
      }),
    );
  });

  it("names the project the URL holds, not another", () => {
    expect(parse(featureMapUrl(OTHER_PROJECT))).toEqual(
      canonical({ kind: "feature-map" }, OTHER_PROJECT),
    );
  });

  it("refuses to build a State chart URL around an id no URL can carry", () => {
    for (const id of ["", ".", ".."]) {
      expect(() => stateChartUrl(PROJECT, page, id)).toThrow();
      expect(() => stateChartUrl(PROJECT, page, "sign-in", { focus: { kind: "state", id } })).toThrow();
    }
  });
});

describe("project-relative reader URLs", () => {
  const DOMAIN_A = "01KVVYDKKCYH7BVQH2V7XA6S07" as FeatureDomainId;
  const DOMAIN_B = "01KVVYDKKCYH7BVQH2V7XA6S08" as FeatureDomainId;

  it("are the canonical URLs without their project", () => {
    const chart = { focus: { kind: "state", id: "awaiting-review" }, returnTo: FEATURE } as const;
    for (const [relative, canonical] of [
      [featureMapWikiUrl(), featureMapUrl(PROJECT)],
      [featureWikiUrl(feature), featureUrl(PROJECT, feature)],
      [pageWikiUrl(page, { section: "How it works" }), readerPageUrl(PROJECT, page, { section: "How it works" })],
      [stateChartWikiUrl(page, "planning-run", chart), stateChartUrl(PROJECT, page, "planning-run", chart)],
    ]) {
      expect(relative.startsWith("/wiki/")).toBe(true);
      expect(inProject(PROJECT, relative)).toBe(canonical);
    }
  });

  it("open a Page with its freshness dialog showing only when asked", () => {
    expect(pageWikiUrl(page, { freshness: true })).toMatch(/\?freshness=open$/);
    expect(pageWikiUrl(page, { returnTo: FEATURE, freshness: true })).toContain(`feature=${FEATURE}&freshness=open`);
    expect(pageWikiUrl(page)).not.toContain("freshness");
  });

  it("keep the level of the Feature map in the query and read it back", () => {
    const url = featureMapWikiUrl({ domain: DOMAIN_A });
    expect(url).toBe(`/wiki/features?domain=${DOMAIN_A}`);
    expect(readFeatureMapPlace(new URL(url, "http://reader.test").searchParams)).toEqual({
      domain: DOMAIN_A,
      list: false,
      overview: false,
      open: [],
    });
    expect(featureMapWikiUrl({ domain: "none" })).toBe("/wiki/features?domain=none");
    expect(readFeatureMapPlace({ domain: "none" }).domain).toBe("none");
    expect(featureMapWikiUrl({})).toBe("/wiki/features");
    expect(readFeatureMapPlace({})).toEqual({ domain: null, list: false, overview: false, open: [] });
  });

  it("keep the list and its open Feature domains in the query and read them back", () => {
    const url = featureMapWikiUrl({ list: true, open: [DOMAIN_A, DOMAIN_B] });
    expect(url).toBe(`/wiki/features?view=list&open=${DOMAIN_A}.${DOMAIN_B}`);
    expect(readFeatureMapPlace(new URL(url, "http://reader.test").searchParams)).toEqual({
      domain: null,
      list: true,
      overview: false,
      open: [DOMAIN_A, DOMAIN_B],
    });
    expect(featureMapWikiUrl({ list: true })).toBe("/wiki/features?view=list");
  });

  it("keep the overview in the query with no level, and a Feature selected in it", () => {
    expect(featureMapWikiUrl({ overview: true, domain: DOMAIN_A })).toBe("/wiki/features?view=overview");
    expect(readFeatureMapPlace({ view: "overview", domain: DOMAIN_A })).toEqual({
      domain: null,
      list: false,
      overview: true,
      open: [],
    });
    const feature = { featureId: FEATURE, name: "Read a Page" };
    expect(overviewFeatureWikiUrl(feature)).toBe(`${featureWikiUrl(feature)}?view=overview`);
  });

  it("give the list no level and the grid no open Feature domain", () => {
    // The list shows every Feature domain, and only the list expands one.
    expect(featureMapWikiUrl({ list: true, domain: DOMAIN_A })).toBe("/wiki/features?view=list");
    expect(featureMapWikiUrl({ domain: DOMAIN_A, open: [DOMAIN_B] })).toBe(
      `/wiki/features?domain=${DOMAIN_A}`,
    );
    expect(readFeatureMapPlace({ view: "list", domain: DOMAIN_A }).domain).toBeNull();
    expect(readFeatureMapPlace({ domain: DOMAIN_A, open: DOMAIN_B }).open).toEqual([]);
  });

  it("read an open Feature domain once, and drop what is not an id", () => {
    expect(
      readFeatureMapPlace({
        view: "list",
        open: `${DOMAIN_A}.nonsense.${DOMAIN_A.toLowerCase()}..${DOMAIN_B}`,
      }).open,
    ).toEqual([DOMAIN_A, DOMAIN_B]);
    expect(readFeatureMapPlace({ domain: "nonsense" }).domain).toBeNull();
    expect(readFeatureMapPlace({ view: "grid" }).list).toBe(false);
  });

  it("give a Feature one URL, with no view state in it", () => {
    expect(featureWikiUrl(feature)).toBe(`/wiki/features/repair-a-drifted-page--${FEATURE}`);
  });

  it("do not change what the URL names: the layer and the list are view state", () => {
    expect(parse(inProject(PROJECT, featureMapWikiUrl({ domain: DOMAIN_A })))).toEqual(
      parse(featureMapUrl(PROJECT)),
    );
    expect(parse(inProject(PROJECT, featureMapWikiUrl({ list: true, open: [DOMAIN_A] })))).toEqual(
      parse(featureMapUrl(PROJECT)),
    );
  });

  it("read the Feature a segment names by its id alone", () => {
    expect(parseFeatureSegment(`anything--${FEATURE.toLowerCase()}`)).toBe(FEATURE);
    expect(parseFeatureSegment(FEATURE)).toBeNull();
    expect(parseFeatureSegment("repair-a-drifted-page")).toBeNull();
  });

  it("read the return context and the chart focus a page's search params carry", () => {
    expect(readReturnContext({ feature: FEATURE })).toBe(FEATURE);
    expect(readReturnContext({ feature: "repair-a-drifted-page" })).toBeNull();
    expect(readChartFocus({ transition: "approve" })).toEqual({ kind: "transition", id: "approve" });
    expect(readChartFocus({ state: "review", transition: "approve" })).toBeNull();
    expect(readChartFocus({ state: "Not An Id" })).toBeNull();
  });
});

describe("ids in the path", () => {
  const malformed = [
    PROJECT.slice(0, 25),
    `${PROJECT}0`,
    PROJECT.replace("S", "I"),
    PROJECT.replace("S", "U"),
    // `toUpperCase` maps the long s to S: a fold wider than ASCII would mint an id.
    PROJECT.replace("S", "ſ"),
    "not-an-id",
    "",
  ];

  it.each(malformed)("does not read %j as a Project id", (id) => {
    expect(parse(`/p/${encodeURIComponent(id)}/wiki/features`)).toEqual(NOT_CANONICAL);
  });

  it.each(malformed)("does not read %j as a Page id", (id) => {
    const segment = encodeURIComponent(`title--${id}`);

    expect(parse(`/p/${PROJECT}/wiki/${segment}`)).toEqual(NOT_CANONICAL);
    expect(parse(`/p/${PROJECT}/wiki/${segment}/chart/sign-in`)).toEqual(NOT_CANONICAL);
  });

  it.each(malformed)("does not read %j as a Feature id", (id) => {
    expect(parse(`/p/${PROJECT}/wiki/features/${encodeURIComponent(`name--${id}`)}`)).toEqual(
      NOT_CANONICAL,
    );
  });

  it("does not read a segment with no descriptive slug or no id as a Page or a Feature", () => {
    for (const segment of [PAGE, `--${PAGE}`, "code-graph-architecture"]) {
      expect(parse(`/p/${PROJECT}/wiki/${segment}`)).toEqual(NOT_CANONICAL);
      expect(parse(`/p/${PROJECT}/wiki/features/${segment}`)).toEqual(NOT_CANONICAL);
    }
  });

  it("reads an id whatever its ASCII case, as a Page id has always been read", () => {
    const lower = (id: string) => id.toLowerCase();

    expect(parse(`/p/${lower(PROJECT)}/wiki/title--${lower(PAGE)}?feature=${lower(FEATURE)}`)).toEqual(
      canonical({ kind: "page", pageId: PAGE, section: null, returnTo: FEATURE }),
    );
    expect(parse(`/p/${lower(PROJECT)}/wiki/features/name--${lower(FEATURE)}`)).toEqual(
      canonical({ kind: "feature", featureId: FEATURE }),
    );
  });
});

describe("descriptive slugs", () => {
  it("are ignored on read, so a renamed Page or Feature keeps its links", () => {
    const renamed = { id: PAGE, title: "Import Graph Design" };

    expect(readerPageUrl(PROJECT, renamed)).not.toBe(readerPageUrl(PROJECT, page));
    expect(parse(readerPageUrl(PROJECT, renamed))).toEqual(parse(readerPageUrl(PROJECT, page)));
    expect(parse(stateChartUrl(PROJECT, renamed, "sign-in"))).toEqual(
      parse(stateChartUrl(PROJECT, page, "sign-in")),
    );
    expect(parse(featureUrl(PROJECT, { featureId: FEATURE, name: "Fix stale docs" }))).toEqual(
      parse(featureUrl(PROJECT, feature)),
    );
  });
});

describe("the query", () => {
  const pageUrl = readerPageUrl(PROJECT, page);
  const chartUrl = stateChartUrl(PROJECT, page, "sign-in");
  const chart = { kind: "state-chart", pageId: PAGE, chartId: "sign-in", returnTo: null };

  it("never decides whether the path names a target", () => {
    expect(parse(`${pageUrl}?feature=not-an-id&h=`)).toEqual(
      canonical({ kind: "page", pageId: PAGE, section: null, returnTo: null }),
    );
    expect(parse(`${chartUrl}?state=`)).toEqual(canonical({ ...chart, focus: null }));
    expect(parse(`${chartUrl}?transition=..`)).toEqual(canonical({ ...chart, focus: null }));
  });

  it("names no focus when it gives a state and a transition together", () => {
    expect(parse(`${chartUrl}?state=idle&transition=submit`)).toEqual(
      canonical({ ...chart, focus: null }),
    );
  });

  it("ignores parameters the contract does not name", () => {
    expect(parse(`${pageUrl}?utm_source=mail&state=idle`)).toEqual(parse(pageUrl));
    expect(parse(`${featureMapUrl(PROJECT)}?feature=${FEATURE}`)).toEqual(
      canonical({ kind: "feature-map" }),
    );
  });
});

describe("legacy /wiki URLs", () => {
  it.each([
    "/wiki",
    "/wiki/",
    canonicalPageUrl(page),
    `${canonicalPageUrl(page)}?h=Details`,
    "/wiki/legacy-storage-slug",
    "/wiki/features",
    planUrl({ kind: "area", slug: "drift-engine" }),
    consolidateUrl("refresh-areas"),
    ...STATIC_WIKI_ROUTE_SLUGS.map((slug) => `/wiki/${slug}`),
  ])("%s names no project", (url) => {
    expect(parse(url)).toEqual(LEGACY);
  });
});

describe("URLs outside the contract", () => {
  it.each([
    "/",
    "/wikis/features",
    "/api/ask",
    "/p",
    `/p/${PROJECT}`,
    `/p/${PROJECT}/wiki`,
    `/p/${PROJECT}/wiki/`,
    `/p/${PROJECT}/features`,
    `/P/${PROJECT}/wiki/features`,
    `/p/${PROJECT}/wiki/Features`,
    `/p/${PROJECT}/wiki/features/`,
    `/p/${PROJECT}/wiki/plan/extra`,
    `/p/${PROJECT}/wiki/title--${PAGE}/chart`,
    `/p/${PROJECT}/wiki/title--${PAGE}/charts/sign-in`,
    `/p/${PROJECT}/wiki/title--${PAGE}/chart/sign-in/extra`,
    `/p/${PROJECT}//wiki/features`,
    `/p/${PROJECT}/wiki/title--${PAGE}/chart/%E0%A4%A`,
  ])("%s is not canonical", (pathname) => {
    expect(parseReaderUrl(pathname)).toEqual(NOT_CANONICAL);
  });

  it("is not canonical for a path that is not absolute", () => {
    expect(parseReaderUrl(`p/${PROJECT}/wiki/features`)).toEqual(NOT_CANONICAL);
  });
});

describe("inProject", () => {
  it.each([
    `${canonicalPageUrl(page)}?h=Why+it%27s+fast+%26+safe`,
    `${canonicalPageUrl(page)}?h=Two%20words#two-words`,
    planUrl({ kind: "coverage" }),
    planUrl({ kind: "area", slug: "drift-engine" }),
    "/wiki/coverage?area=team%2Fdocs",
    consolidateUrl("refresh-areas"),
    "/wiki/ask",
  ])("keeps the path, query and fragment of %s", (url) => {
    const before = new URL(url, "http://reader.test");
    const after = new URL(inProject(PROJECT, url), "http://reader.test");

    expect(after.pathname).toBe(`/p/${PROJECT}${before.pathname}`);
    expect([...after.searchParams]).toEqual([...before.searchParams]);
    expect(after.hash).toBe(before.hash);
    expect(parse(inProject(PROJECT, url))).toMatchObject({ kind: "canonical", projectId: PROJECT });
  });

  it.each([
    "",
    "wiki/plan",
    "/wikis",
    "/wikipedia/plan",
    "/api/ask",
    "/",
    `/p/${PROJECT}/wiki/plan`,
    "//example.com/wiki/plan",
    "https://example.com/wiki/plan",
  ])("refuses %j, which is not a project-relative /wiki URL", (url) => {
    expect(() => inProject(PROJECT, url)).toThrow();
  });
});

/**
 * The rule the contract exists for: an explicit Project id never falls back
 * to the app's current project. A real registry in a scratch home and real
 * wiki dirs, as in `project-checkouts.test.ts`.
 */
describe("a canonical URL and the app's current project", () => {
  let scratch: string;
  let work: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-reader-url-");
    const home = join(scratch, "home");
    work = join(scratch, "work");
    await mkdir(home);
    await mkdir(work);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    // The registry bootstraps itself on CODEWIKI_TARGET or the process cwd;
    // a path that is no directory keeps it to the projects a test adds.
    vi.stubEnv("CODEWIKI_TARGET", join(scratch, "no-such-project"));
    vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  /** A registered source root whose in-repo wiki dir holds a freshly minted Project id. */
  async function project(name: string) {
    const path = join(work, name);
    const wikiDir = join(path, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    await addProject({ path });
    const minted = await establishProjectId(wikiDir, {
      authority: "human",
      request: { kind: "init" },
    });
    if (minted.status !== "minted") throw new Error(`expected a mint, got ${minted.status}`);
    return { path, wikiDir, id: minted.id };
  }

  /** The Project id `url` names, resolved against the registry as it is now. */
  async function resolveUrl(url: string) {
    const parsed = parse(url);
    if (parsed.kind !== "canonical") throw new Error(`${url} parsed as ${parsed.kind}`);
    return resolveRegisteredProjectId(parsed.projectId);
  }

  async function switchTo(path: string) {
    await setCurrentProject(path);
    expect((await getCurrentProject())?.path).toBe(path);
  }

  it("resolves each URL to the checkout of the project it names, whichever project is current", async () => {
    const alpha = await project("alpha");
    const beta = await project("beta");
    expect(beta.id).not.toBe(alpha.id);
    const links = [
      { url: featureMapUrl(alpha.id), names: alpha },
      { url: readerPageUrl(beta.id, page, { section: "Details", returnTo: FEATURE }), names: beta },
      { url: stateChartUrl(alpha.id, page, "sign-in", { focus: { kind: "state", id: "idle" } }), names: alpha },
      { url: inProject(beta.id, planUrl({ kind: "coverage" })), names: beta },
    ];

    for (const current of [alpha, beta, alpha, beta]) {
      await switchTo(current.path);

      for (const { url, names } of links) {
        expect(await resolveUrl(url), url).toMatchObject({
          kind: "resolved",
          checkout: { project: { path: names.path }, wikiDir: names.wikiDir },
        });
      }
      expect(await resolveUrl(featureMapUrl(OTHER_PROJECT))).toEqual({ kind: "unknown" });
      expect(parse(canonicalPageUrl(page))).toEqual(LEGACY);
    }
  });

  it("answers ambiguous for a URL whose Project id two checkouts hold, whichever project is current", async () => {
    const original = await project("original");
    const other = await project("other");
    const copy = join(work, "copy");
    await cp(original.path, copy, { recursive: true });
    await addProject({ path: copy });
    const url = featureUrl(original.id, feature);

    for (const current of [original.path, copy, other.path]) {
      await switchTo(current);
      const resolution = await resolveUrl(url);

      expect(resolution.kind).toBe("ambiguous");
      if (resolution.kind !== "ambiguous") return;
      expect(resolution.checkouts.map(({ project }) => project.path).sort()).toEqual(
        [original.path, copy].sort(),
      );
      expect(await resolveUrl(featureMapUrl(other.id))).toMatchObject({
        kind: "resolved",
        checkout: { project: { path: other.path } },
      });
    }
  });
});

/**
 * The module may not depend on anything that reads the registry, the current
 * project included, and it has to stay loadable in a browser. The LAYERS lint
 * cannot say either: `src/lib/projects` sits below every wiki layer.
 */
describe("what the module can reach", () => {
  const srcDir = resolve(import.meta.dirname, "..", "..", "..");
  const inSrc = (...parts: string[]) => join(srcDir, ...parts);

  /** Every module `entry` loads at runtime, through `import type` never. */
  function runtimeImports(entry: string): { files: string[]; packages: string[] } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string) => {
      if (files.has(file)) return;
      files.add(file);
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      const imports =
        /(?:^|[\s;}])(?:import|export)\s+(?!type\b)(?:[\s\S]*?\sfrom\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
      for (const match of code.matchAll(imports)) {
        const specifier = match[1] ?? match[2];
        if (!specifier) continue;
        const base = specifier.startsWith("@/")
          ? inSrc(specifier.slice(2))
          : specifier.startsWith(".")
            ? resolve(dirname(file), specifier)
            : null;
        const found =
          base &&
          ["", ".ts", ".tsx"]
            .map((extension) => base + extension)
            .find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile());
        if (found) visit(found);
        else packages.add(specifier);
      }
    };
    visit(entry);
    return {
      files: [...files].map((file) => relative(srcDir, file).split(sep).join("/")),
      packages: [...packages],
    };
  }

  it("sees the registry behind a module that does read it", () => {
    const { files, packages } = runtimeImports(inSrc("lib", "wiki", "workspace", "project-checkouts.ts"));

    expect(files).toContain("lib/projects/registry.ts");
    expect(packages.some((name) => name.startsWith("node:"))).toBe(true);
  });

  it("reaches neither the registry nor Node from reader-url.ts", () => {
    const { files, packages } = runtimeImports(inSrc("lib", "wiki", "placement", "reader-url.ts"));

    expect(files).toContain("lib/wiki/page/page-url.ts");
    expect(files.filter((file) => file.startsWith("lib/projects/"))).toEqual([]);
    expect(files).not.toContain("lib/wiki/store/target.ts");
    expect(packages).toEqual([]);
  });
});
