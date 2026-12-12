import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newPageId } from "@/lib/wiki/page/id";
import { scratchDir } from "@/test/scratch-dir";
import { newFeatureDomainId, newFeatureId, newFeatureMapId } from "./id";
import { loadFeatureMap, parseFeatureMap } from "./load";
import { V1_CAPTURE_REASON } from "./migrate";
import type { FeatureMap } from "./schema";

/**
 * A map the way a person would write the M2 sample: every id taken from the
 * minting functions, every piece of evidence still uncaptured.
 */
function sampleMap(): FeatureMap {
  const reading = newFeatureDomainId();
  const searching = newFeatureDomainId();
  const searchPage = newPageId();
  return {
    schemaVersion: 4,
    mapId: newFeatureMapId(),
    appScope: "The CodeWiki reader app and its CLI.",
    checkedScope: ["Reader routes under src/app/(app)/wiki", "CLI commands in src/cli"],
    unknowns: ["Whether the Live endpoint offers anything the reader does not."],
    featureDomains: [
      { domainId: reading, name: "Reading the wiki", parentDomainId: null },
      { domainId: searching, name: "Finding a Page", parentDomainId: reading },
    ],
    features: [
      {
        featureId: newFeatureId(),
        name: "Search the wiki",
        userGoal: "Find the Page that answers a question.",
        actor: "A developer reading the wiki",
        expectedOutcome: "A ranked list of Pages, each opening at the match.",
        boundary: "Searches Page titles and bodies of one project.",
        nonGoals: ["Searching source code"],
        domainId: searching,
        handsOverTo: [],
        evidence: [
          {
            reference: { kind: "symbol", path: "src/lib/wiki/search/search.ts", symbol: "searchWiki" },
            capture: { state: "uncaptured" },
          },
          { reference: { kind: "lines", path: "src/app/search.tsx", lines: [10, 42] }, capture: { state: "uncaptured" } },
        ],
        pages: [
          { state: "linked", pageId: searchPage },
          { state: "pending", description: "A Flow Page for search ranking." },
        ],
        stateCharts: {
          applicability: "applicable",
          reason: "A search has visible waiting, empty and result states.",
          links: [
            { state: "linked", ownerPageId: searchPage, chartId: "search-a-query" },
            { state: "pending", description: "The chart for filtering results." },
          ],
        },
      },
      {
        featureId: newFeatureId(),
        name: "Open a Page by link",
        userGoal: "Land on a Page from a bookmark.",
        actor: "Anyone holding a link",
        expectedOutcome: "The Page opens, whatever its current title.",
        boundary: "Resolves a Page id of the project the link names.",
        nonGoals: [],
        domainId: null,
        handsOverTo: [],
        evidence: [
          {
            reference: { kind: "file", path: "src/lib/wiki/page/page-url.ts" },
            capture: {
              state: "captured",
              contentHash: "sha256:9f2c",
              snapshot: { commit: "ec625798", clean: true },
              capturedAt: "2026-11-18T09:30:00.000Z",
            },
          },
        ],
        pages: [],
        stateCharts: { applicability: "not-applicable", reason: "Opening a link is one step." },
      },
    ],
    retiredFeatures: [],
  };
}

/** `sampleMap()` after `edit`, as the text of a file. */
function edited(edit: (map: FeatureMap) => unknown): string {
  const map = sampleMap();
  return JSON.stringify(edit(map) ?? map);
}

describe("reading a Feature map file", () => {
  let root: string;
  let wikiDir: string;

  beforeEach(async () => {
    root = await scratchDir("codewiki-feature-map-");
    wikiDir = join(root, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const mapFile = () => join(wikiDir, "feature-map.json");

  it("keeps a merge trail through later resolutions and rejects broken question history", () => {
    const merge = { action: "merge", question: "Is there a CLI?", into: "Which CLI?", reason: "Same scope." };
    const resolve = { action: "resolve", question: "Which CLI?", reason: "See the CLI guide." };
    const read = (unknowns: string[], ...unknownReviews: unknown[]) =>
      parseFeatureMap(JSON.stringify({ ...sampleMap(), unknowns, unknownReviews })).status;
    expect(read([merge.into], merge)).toBe("ok");
    expect(read([], merge, resolve)).toBe("ok");
    expect(read([], merge)).toBe("corrupt");
    expect(read([], resolve, merge)).toBe("corrupt");
    expect(read([], merge, { ...merge, question: merge.into, into: merge.question })).toBe("corrupt");
    expect(read([merge.into.toUpperCase()], resolve)).toBe("corrupt");
    expect(read([], resolve, resolve)).toBe("corrupt");
  });

  it("returns the Features, Feature domains and links of a valid map", async () => {
    const sample = sampleMap();
    await writeFile(mapFile(), JSON.stringify(sample, null, 2), "utf8");

    const loaded = await loadFeatureMap(wikiDir);

    expect(loaded).toEqual({ status: "ok", path: mapFile(), map: sample, storedVersion: 4 });
  });

  it("reads a file saved with CRLF line endings and a byte-order mark", async () => {
    const sample = sampleMap();
    const windowsText = "\uFEFF" + JSON.stringify(sample, null, 2).replace(/\n/g, "\r\n");
    await writeFile(mapFile(), windowsText, "utf8");

    expect(await loadFeatureMap(wikiDir)).toMatchObject({ status: "ok", map: sample });
  });

  it("reports a wiki with no Feature map as missing", async () => {
    expect(await loadFeatureMap(wikiDir)).toEqual({ status: "missing", path: mapFile() });
    expect(await loadFeatureMap(join(wikiDir, "no-such-wiki"))).toMatchObject({ status: "missing" });
  });

  it("reports a file it cannot read as unreadable, with the reason", async () => {
    await mkdir(mapFile());

    const loaded = await loadFeatureMap(wikiDir);

    expect(loaded.status).toBe("unreadable");
    expect(loaded).toMatchObject({ path: mapFile(), reason: expect.stringMatching(/\S/) });
  });

  it.each([
    ["truncated JSON", '{"schemaVersion": 2, "mapId": '],
    ["an empty file", ""],
    ["a JSON array", "[]"],
    ["no schemaVersion", edited((map) => ({ ...map, schemaVersion: undefined }))],
    ["a schemaVersion that is not a version", edited((map) => ({ ...map, schemaVersion: "2" }))],
  ])("reports %s as corrupt, never as missing", async (_name, text) => {
    await writeFile(mapFile(), text, "utf8");

    const loaded = await loadFeatureMap(wikiDir);

    expect(loaded.status).toBe("corrupt");
    expect(loaded).toMatchObject({ path: mapFile(), problems: [expect.stringMatching(/\S/)] });
  });

  it("reads a version 3 map without inserting review history or changing the file", async () => {
    const sample = sampleMap();
    const bytes = JSON.stringify({ ...sample, schemaVersion: 3 });
    await writeFile(mapFile(), bytes);
    expect(await loadFeatureMap(wikiDir)).toMatchObject({ status: "ok", map: sample, storedVersion: 3 });
    expect(await readFile(mapFile(), "utf8")).toBe(bytes);
  });

  it("reports a map of another version as unsupported without judging its content", async () => {
    await writeFile(mapFile(), JSON.stringify({ schemaVersion: 5, shapeOfTheFuture: true }), "utf8");

    expect(await loadFeatureMap(wikiDir)).toEqual({
      status: "unsupported-version",
      path: mapFile(),
      found: 5,
      supported: 4,
    });
  });

  describe("a map of version 1", () => {
    /** The sample as version 1 wrote it: no capture time, and no reason on an uncaptured entry. */
    function version1(): Record<string, unknown> {
      const map = JSON.parse(JSON.stringify(sampleMap()));
      map.schemaVersion = 1;
      delete map.retiredFeatures;
      delete map.features[1].evidence[0].capture.capturedAt;
      return map;
    }

    it("is read as the current version reads it, and says which version the file holds", async () => {
      const text = JSON.stringify(version1(), null, 2);
      await writeFile(mapFile(), text, "utf8");

      const loaded = await loadFeatureMap(wikiDir);

      const sample = sampleMap();
      expect(loaded).toMatchObject({ status: "ok", storedVersion: 1 });
      if (loaded.status !== "ok") return;
      expect(loaded.map.schemaVersion).toBe(4);
      expect(loaded.map.features.map((feature) => feature.name)).toEqual(
        sample.features.map((feature) => feature.name),
      );
    });

    it("reads a version 2 map, which has no hand-overs, as a current map that has none", async () => {
      // Version 3 adds only `handsOverTo`, which a Feature may leave out (COD-248).
      const sample = sampleMap();
      const { features, ...rest } = sample;
      const version2 = {
        ...rest,
        schemaVersion: 2,
        features: features.map((feature) =>
          Object.fromEntries(Object.entries(feature).filter(([key]) => key !== "handsOverTo")),
        ),
      };
      await writeFile(mapFile(), JSON.stringify(version2, null, 2), "utf8");

      const loaded = await loadFeatureMap(wikiDir);

      expect(loaded).toEqual({ status: "ok", path: mapFile(), map: sample, storedVersion: 2 });
    });

    it("is not rewritten by a read", async () => {
      const text = JSON.stringify(version1(), null, 2);
      await writeFile(mapFile(), text, "utf8");

      await loadFeatureMap(wikiDir);

      expect(await readFile(mapFile(), "utf8")).toBe(text);
    });

    it("holds no capture CodeWiki took: a hash typed by hand reads as not captured, with the reason", () => {
      const parsed = parseFeatureMap(JSON.stringify(version1()));

      expect(parsed.status).toBe("ok");
      if (parsed.status !== "ok") return;
      expect(parsed.map.features[1].evidence[0]).toEqual({
        reference: { kind: "file", path: "src/lib/wiki/page/page-url.ts" },
        capture: { state: "uncaptured", reason: V1_CAPTURE_REASON },
      });
      expect(parsed.map.features[0].evidence[0].capture).toEqual({ state: "uncaptured" });
    });

    it("is still judged: what was wrong in version 1 is reported at its place in the file", () => {
      const map = version1() as { featureDomains: { parentDomainId: string }[] };
      map.featureDomains[0].parentDomainId = map.featureDomains[1].parentDomainId;
      const parsed = parseFeatureMap(JSON.stringify({ ...map, features: "none" }));

      expect(parsed).toMatchObject({ status: "corrupt" });
      if (parsed.status === "corrupt") expect(parsed.problems.join(" ")).toContain("features:");
    });
  });
});

describe("what a Feature map may not say", () => {
  /** The problems of a file that must not load, as one text to search. */
  function problemsOf(text: string): string {
    const parsed = parseFeatureMap(text);
    if (parsed.status !== "corrupt") throw new Error(`expected a corrupt map, got ${parsed.status}`);
    return parsed.problems.join("\n");
  }

  it("accepts the sample these cases are edits of", () => {
    expect(parseFeatureMap(edited(() => undefined)).status).toBe("ok");
  });

  it("rejects two Features with one id, naming it", () => {
    let id = "";
    const text = edited((map) => {
      id = map.features[0].featureId;
      map.features[1].featureId = map.features[0].featureId;
    });
    expect(problemsOf(text)).toContain(id);
  });

  it("rejects two Feature domains with one id, naming it", () => {
    let id = "";
    const text = edited((map) => {
      id = map.featureDomains[0].domainId;
      map.featureDomains.push({ domainId: map.featureDomains[0].domainId, name: "Again", parentDomainId: null });
    });
    expect(problemsOf(text)).toContain(id);
  });

  it("rejects an id shared by a Feature and a Feature domain, naming it", () => {
    let id = "";
    const text = edited((map) => {
      id = map.featureDomains[0].domainId;
      (map.features[1] as { featureId: string }).featureId = id;
    });
    expect(problemsOf(text)).toContain(id);
  });

  it("rejects a Feature domain id reused as a linked Page's id, naming it", () => {
    let id = "";
    const text = edited((map) => {
      id = map.featureDomains[0].domainId;
      map.features[1].pages = [{ state: "linked", pageId: id }] as never;
    });
    expect(problemsOf(text)).toContain(id);
  });

  it("rejects a Feature in a Feature domain the map does not hold, naming it", () => {
    const stranger = newFeatureDomainId();
    const text = edited((map) => {
      map.features[0].domainId = stranger;
    });
    expect(problemsOf(text)).toContain(stranger);
  });

  it("rejects a Feature domain inside one the map does not hold, naming it", () => {
    const stranger = newFeatureDomainId();
    const text = edited((map) => {
      map.featureDomains[0].parentDomainId = stranger;
    });
    expect(problemsOf(text)).toContain(stranger);
  });

  it("rejects a Feature domain inside itself, naming it", () => {
    let id = "";
    const text = edited((map) => {
      id = map.featureDomains[0].domainId;
      map.featureDomains[0].parentDomainId = map.featureDomains[0].domainId;
    });
    expect(problemsOf(text)).toContain(id);
  });

  it("rejects Feature domains that contain each other, naming each once", () => {
    const ids: string[] = [];
    const text = edited((map) => {
      const [outer, inner] = map.featureDomains;
      const tail = { domainId: newFeatureDomainId(), name: "Below the loop", parentDomainId: inner.domainId };
      map.featureDomains.push(tail);
      outer.parentDomainId = inner.domainId;
      ids.push(outer.domainId, inner.domainId, tail.domainId);
    });

    const problems = problemsOf(text).split("\n");
    const [outer, inner, tail] = ids;

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(outer);
    expect(problems[0]).toContain(inner);
    expect(problems[0]).not.toContain(tail);
  });

  it.each([
    ["lowercase", (id: string) => id.toLowerCase()],
    ["too short", (id: string) => id.slice(1)],
    ["a letter the encoding leaves out", (id: string) => `${id.slice(0, -1)}U`],
  ])("rejects an id that is %s, naming it", (_name, spoil) => {
    for (const place of ["mapId", "domainId", "featureId", "pageId"] as const) {
      let spoiled = "";
      const text = edited((map) => {
        const holder =
          place === "mapId"
            ? map
            : place === "domainId"
              ? map.featureDomains[1]
              : place === "featureId"
                ? map.features[0]
                : (map.features[0].pages[0] as { pageId: string });
        spoiled = spoil((holder as Record<string, string>)[place]);
        (holder as Record<string, string>)[place] = spoiled;
      });
      expect(problemsOf(text), place).toContain(JSON.stringify(spoiled));
    }
  });

  it.each<[string, (map: FeatureMap) => void]>([
    [
      "a Feature with no Map evidence",
      (map) => {
        map.features[0].evidence = [];
      },
    ],
    [
      "one Reference cited twice by a Feature",
      (map) => {
        map.features[0].evidence.push(map.features[0].evidence[0]);
      },
    ],
    [
      "a captured hash with no source snapshot",
      (map) => {
        map.features[0].evidence[0].capture = {
          state: "captured",
          contentHash: "sha256:1",
          capturedAt: "2026-11-18T09:30:00.000Z",
        } as never;
      },
    ],
    [
      "a captured hash with no capture time",
      (map) => {
        map.features[0].evidence[0].capture = {
          state: "captured",
          contentHash: "sha256:1",
          snapshot: { commit: "ec625798", clean: true },
        } as never;
      },
    ],
    [
      "a capture time that is not an instant",
      (map) => {
        map.features[0].evidence[0].capture = {
          state: "captured",
          contentHash: "sha256:1",
          snapshot: { commit: "ec625798", clean: true },
          capturedAt: "yesterday",
        } as never;
      },
    ],
    [
      "a blank reason on evidence that is not captured",
      (map) => {
        map.features[0].evidence[0].capture = { state: "uncaptured", reason: " " };
      },
    ],
    [
      "a hash on evidence that is not captured",
      (map) => {
        map.features[0].evidence[0].capture = { state: "uncaptured", contentHash: "sha256:1" } as never;
      },
    ],
    [
      "a hash written on the Reference itself",
      (map) => {
        map.features[0].evidence[0].reference = {
          kind: "file",
          path: "src/a.ts",
          body_hash: "sha256:1",
        } as never;
      },
    ],
    [
      "a pending link that names a Page",
      (map) => {
        map.features[0].pages[1] = { state: "pending", description: "Soon.", pageId: newPageId() } as never;
      },
    ],
    [
      "a linked Page with no id",
      (map) => {
        map.features[0].pages[0] = { state: "linked" } as never;
      },
    ],
    [
      "one Page linked twice by a Feature",
      (map) => {
        map.features[0].pages.push(map.features[0].pages[0]);
      },
    ],
    [
      "a State chart on a Feature no chart applies to",
      (map) => {
        map.features[1].stateCharts = {
          applicability: "not-applicable",
          reason: "One step.",
          links: [{ state: "pending", description: "A chart anyway." }],
        } as never;
      },
    ],
    [
      "a chart applicability with no reason",
      (map) => {
        map.features[1].stateCharts = { applicability: "undetermined", reason: " " } as never;
      },
    ],
    [
      "a retired Feature whose id a Feature still holds",
      (map) => {
        map.retiredFeatures.push({ featureId: map.features[0].featureId, name: "Gone", successors: [] });
      },
    ],
    [
      "a retired Feature whose successor is not in the map",
      (map) => {
        map.retiredFeatures.push({ featureId: newFeatureId(), name: "Gone", successors: [newFeatureId()] });
      },
    ],
    [
      "a retired Feature that succeeds itself",
      (map) => {
        const gone = newFeatureId();
        map.retiredFeatures.push({ featureId: gone, name: "Gone", successors: [gone] });
      },
    ],
    [
      "a key the format does not have",
      (map) => {
        (map.features[0] as Record<string, unknown>).nonGoal = "A misspelt key.";
      },
    ],
  ])("rejects %s", (_name, edit) => {
    expect(parseFeatureMap(edited(edit)).status).toBe("corrupt");
  });

  it("accepts a retired Feature whose successors are Features or retired in their turn", () => {
    const text = edited((map) => {
      const first = newFeatureId();
      const second = newFeatureId();
      map.retiredFeatures.push(
        { featureId: first, name: "Split once", successors: [second, map.features[0].featureId] },
        { featureId: second, name: "Split twice", successors: [map.features[1].featureId] },
      );
    });
    expect(parseFeatureMap(text).status).toBe("ok");
  });

  it("accepts a Feature whose chart applicability is undetermined", () => {
    const text = edited((map) => {
      map.features[1].stateCharts = { applicability: "undetermined", reason: "Not examined yet." } as never;
    });
    expect(parseFeatureMap(text).status).toBe("ok");
  });
});
