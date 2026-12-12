/**
 * The Feature route run over a real temp wiki (COD-309 review). The app's
 * registry lookups use fixtures. Opening the Feature map can swap in another
 * wiki at that very moment, so a test can replace the wiki after the checkout
 * check. The route's element is inspected, never rendered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { testFeature, testMap } from "@/test/feature-map";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import { ASK_CHECKOUT_PARAM, readCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import type { ProjectId } from "@/lib/wiki/placement/policy";

const state = vi.hoisted(() => ({
  target: { cwd: "", wikiDir: "" },
  replacement: undefined as { moveIn: () => Promise<void>; restore: () => Promise<void> } | undefined,
}));

vi.mock("@/lib/wiki/store/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/store/target")>()),
  resolveAppWikiTarget: async () => state.target,
}));
vi.mock("@/lib/wiki/workspace/reader-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/workspace/reader-scope")>();
  return {
    ...actual,
    resolveReaderScope: async (projectId: ProjectId | undefined) =>
      projectId === undefined ? actual.resolveReaderScope(projectId) : { kind: "served", target: state.target, projectId },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const replacement = basename(String(args[0])) === "feature-map.json" ? state.replacement : undefined;
      if (!replacement) return actual.open(...args);
      state.replacement = undefined;
      await replacement.moveIn();
      try {
        const handle = await actual.open(...args);
        const close = handle.close.bind(handle);
        // Windows requires the replacement's file handle to close before renaming its directory.
        handle.close = async () => {
          await close();
          await replacement.restore();
        };
        return handle;
      } catch (error) {
        await replacement.restore();
        throw error;
      }
    },
  };
});
// The screen reads far more than the map; the route's choice of map is what is under test.
vi.mock("../screen", () => ({ FeatureMapScreen: () => null }));

const { default: Route, generateMetadata } = await import("./page");
const FeaturePage = async (props: Parameters<typeof Route>[0]) => (await Route(props))?.props.children;
const { FeatureMapScreen } = await import("../screen");
const { AskCitationRefused, CHECKOUT_MOVED_REASON } = await import("@/components/wiki/ask-citation-refused");

const PROJECT_ID = "01KVX7VWB4F86C0BWZD2EKVRKK" as ProjectId;
const feature = testFeature("Check out");

type Element = { type: unknown; props: Record<string, unknown> };

const segment = () => featureWikiUrl(feature).split("/").at(-1)!;

async function request(checked: boolean) {
  const checkout = await readCheckoutToken(PROJECT_ID, state.target);
  return {
    params: Promise.resolve({ feature: segment(), projectId: PROJECT_ID }),
    searchParams: Promise.resolve(checked ? { [ASK_CHECKOUT_PARAM]: checkout! } : {}),
  };
}

/** A wiki whose map names the same Feature id under another name, swapped in when the map is opened. */
async function replacementWiki() {
  const { cwd, wikiDir } = state.target;
  const replacement = join(cwd, "replacement-wiki");
  const original = join(cwd, "original-wiki");
  await mkdir(replacement, { recursive: true });
  await writeFile(featureMapPath(replacement), serializeFeatureMap(testMap([{ ...feature, name: "Another checkout's Feature" }])));
  return {
    async moveIn() {
      await rename(wikiDir, original);
      await rename(replacement, wikiDir);
    },
    async restore() {
      await rename(wikiDir, replacement);
      await rename(original, wikiDir);
    },
  };
}

beforeEach(async () => {
  const cwd = await scratchDir("feature-route-");
  state.target = { cwd, wikiDir: join(cwd, ".codewiki") };
  state.replacement = undefined;
  await mkdir(state.target.wikiDir, { recursive: true });
  await writeFile(featureMapPath(state.target.wikiDir), serializeFeatureMap(testMap([feature])));
});

afterEach(async () => {
  await rm(state.target.cwd, { recursive: true, force: true, maxRetries: 5 });
});

describe("Feature route under a checked Workspace link (COD-309 review)", () => {
  it.each(["screen", "metadata"] as const)("refuses the %s when the wiki is replaced after the checkout check", async (surface) => {
    const checked = await request(true);
    state.replacement = await replacementWiki();
    const response =
      surface === "screen" ? ((await FeaturePage(checked)) as Element) : await generateMetadata(checked);
    // The map was opened inside the swap, and nothing of the other checkout was used.
    expect(state.replacement).toBeUndefined();
    if (surface === "screen") {
      expect(response).toMatchObject({
        type: AskCitationRefused,
        props: { reason: CHECKOUT_MOVED_REASON, title: "This linked Feature is not opened" },
      });
    } else {
      expect(response).toEqual({ title: "Not opened" });
    }
  });

  it("checks a project Feature map link again before showing its proposals", async () => {
    const { default: MapPage } = await import("../page");
    const checked = await request(true);
    const response = await MapPage(checked);
    expect(response?.props.children).toMatchObject({ type: FeatureMapScreen, props: { load: { status: "ok" } } });
    const replacement = await replacementWiki();
    await replacement.moveIn();
    try {
      const moved = await MapPage(checked);
      expect(moved?.props.children).toMatchObject({ type: AskCitationRefused, props: { reason: CHECKOUT_MOVED_REASON } });
    } finally {
      await replacement.restore();
    }
  });

  it("hands the screen the one map it checked, and its title comes from that same map", async () => {
    const checked = await request(true);
    expect(await generateMetadata(checked)).toEqual({ title: "Check out · Feature map" });
    const page = (await FeaturePage(checked)) as Element;
    expect(page.type).toBe(FeatureMapScreen);
    expect(page.props.load).toMatchObject({ status: "ok", map: { features: [expect.objectContaining({ name: "Check out" })] } });
  });

  it("reads as before without a checkout value", async () => {
    const plain = await request(false);
    expect(await generateMetadata(plain)).toEqual({ title: "Check out · Feature map" });
    const page = (await FeaturePage(plain)) as Element;
    expect(page.type).toBe(FeatureMapScreen);
    expect(page.props.load).toMatchObject({ status: "ok" });
  });
});
