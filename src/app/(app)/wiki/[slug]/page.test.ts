/**
 * The reader route run whole over a real temp wiki. The app's registry
 * lookups and GitPort use fixtures. The Page read can pause before touching
 * disk so a test can replace the wiki at a known point in the request.
 * The route's element is inspected, never rendered: what it hands the
 * shell is the behaviour under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import { answered } from "@/lib/git-internal";
import { createFakeGit, type FakeCommitGraph } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";
import { writePage } from "@/test/page-file";
import { ASK_CHECKOUT_PARAM, readCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { pagePath } from "@/lib/wiki/store/layout";
import { readPage } from "@/lib/wiki/store/read";
import { buildRoutingMap } from "@/lib/wiki/store/routing-map";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import type { PageRouteDeps } from "@/lib/wiki/reader/page-route";

const state = vi.hoisted(() => ({
  target: { cwd: "", wikiDir: "" },
  git: null as unknown as GitPort,
  beforePageRead: undefined as (() => Promise<void>) | undefined,
  fileReplacement: undefined as { path: string; moveIn: () => Promise<void>; restore: () => Promise<void> } | undefined,
  routingMapMiss: false,
  /** Every GitPort method the route reached, in call order. */
  gitCalls: [] as string[],
}));

vi.mock("@/lib/wiki/store/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/store/target")>()),
  resolveAppWikiTarget: async () => state.target,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const takeReplacement = (path: unknown) => {
    if (state.fileReplacement?.path !== path) return;
    const replacement = state.fileReplacement;
    state.fileReplacement = undefined;
    return replacement;
  };
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const replacement = takeReplacement(args[0]);
      if (!replacement) return actual.readFile(...args);
      await replacement.moveIn();
      try {
        return await actual.readFile(...args);
      } finally {
        await replacement.restore();
      }
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const replacement = takeReplacement(args[0]);
      if (!replacement) return actual.open(...args);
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
vi.mock("@/lib/wiki/workspace/reader-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/workspace/reader-scope")>();
  return {
    ...actual,
    resolveReaderScope: async (projectId: ProjectId | undefined) => projectId === undefined
      ? actual.resolveReaderScope(projectId)
      : { kind: "served", target: state.target, projectId },
  };
});
vi.mock("@/lib/wiki/reader/page-route", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/reader/page-route")>();
  return {
    ...actual,
    resolvePageRequest: async (slug: string, wikiDir: string, deps?: PageRouteDeps) => {
      await state.beforePageRead?.();
      return actual.resolvePageRequest(slug, wikiDir, state.routingMapMiss ? {
        readOne: readPage,
        loadCorpus: loadWikiPagesCached,
        ...deps,
        loadMap: async () => buildRoutingMap([]),
      } : deps);
    },
  };
});
vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  const systemGit = new Proxy({} as GitPort, {
    get: (_, method: keyof GitPort) => {
      const call = state.git[method];
      if (typeof call !== "function") return call;
      return (...args: unknown[]) => {
        state.gitCalls.push(method);
        return (call as (...a: unknown[]) => unknown)(...args);
      };
    },
  });
  return { ...actual, systemGit };
});

const { default: Route, generateMetadata } = await import("./page");
const WikiPage = async (props: Parameters<typeof Route>[0]) => (await Route(props))?.props.children;
const { AskCitationRefused, CHECKOUT_MOVED_REASON } = await import("@/components/wiki/ask-citation-refused");
const { MalformedPageView } = await import("@/components/wiki/malformed-page");
const { ReaderShell } = await import("@/components/wiki/reader-shell");
const { _resetPlacementMemoForTests } = await import("@/lib/wiki/placement/evidence-placement");
const { _resetTrunkOrderCacheForTests } = await import("@/lib/wiki/freshness/lag-trunk");

const c1 = "c1".repeat(20);
const c2 = "c2".repeat(20);
const CITED = "src/auth.ts";
const PROJECT_ID = "01KVX7VWB4F86C0BWZD2EKVRKK" as ProjectId;
const PAGE_ID = "01KVX7VWB4F86C0BWZD2EKVRKM";

/** c1 ─ c2, c2 touching the cited file; main and HEAD at c2. */
function clone(): FakeCommitGraph {
  return {
    commits: [
      { sha: c1, files: [CITED], committedAt: 1_000 },
      { sha: c2, parents: [c1], files: [CITED], committedAt: 2_000 },
    ],
    refs: { "refs/heads/main": c2 },
    head: c2,
    gitVersion: "git version 2.45.0",
  };
}

function git(): GitPort {
  return createFakeGit({ graph: clone(), changedFiles: [], dirtyFiles: [], files: [CITED] });
}


const AUTH = [
  "---",
  "title: Auth",
  "type: module",
  `generated_at_sha: ${c1}`,
  "references:",
  "  - kind: file",
  `    path: ${CITED}`,
  "---",
  "",
  "Auth prose.",
  "",
].join("\n");

const MALFORMED = [
  "---",
  "title: Broken citation",
  "type: module",
  "generated_at_sha: abc123",
  "---",
  "",
  '<Citation symbol="login" />',
  "",
].join("\n");

type Element = { type: unknown; props: Record<string, unknown> };

const open = async (slug: string): Promise<Element> =>
  (await WikiPage({
    params: Promise.resolve({ slug }),
    searchParams: Promise.resolve({}),
  })) as Element;

async function citationRequest(slug: string) {
  const checkout = await readCheckoutToken(PROJECT_ID, state.target);
  expect(checkout).toEqual(expect.any(String));
  return {
    params: Promise.resolve({ slug, projectId: PROJECT_ID }),
    searchParams: Promise.resolve({ [ASK_CHECKOUT_PARAM]: checkout! }),
  };
}

async function replacementWiki(pageId?: string) {
  const { cwd, wikiDir } = state.target;
  const replacement = join(cwd, "replacement-wiki");
  const original = join(cwd, "original-wiki");
  const source = AUTH.replace("title: Auth", "title: Other checkout").replace("Auth prose.", "Replacement prose.");
  await writePage("auth", pageId ? source.replace("---\n", `---\nid: ${pageId}\n`) : source, { wikiDir: replacement });
  return {
    path: pagePath(wikiDir, "auth"),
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
  _resetPlacementMemoForTests();
  _resetTrunkOrderCacheForTests();
  vi.stubEnv("CODEWIKI_TRUNK_REMOTE", "");
  const cwd = await scratchDir("reader-route-");
  state.target = { cwd, wikiDir: join(cwd, ".codewiki") };
  state.git = git();
  state.gitCalls.length = 0;
  state.beforePageRead = undefined;
  state.fileReplacement = undefined;
  state.routingMapMiss = false;
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, CITED), "export const auth = 1;\n", "utf8");
  await writePage("auth", AUTH, { wikiDir: state.target.wikiDir });
  await writePage("broken-citation", MALFORMED, { wikiDir: state.target.wikiDir });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(state.target.cwd, { recursive: true, force: true });
});

describe("Workspace Ask citation reader", () => {
  it.each(["Page", "metadata"] as const)("refuses %s when the wiki is replaced between the checkout check and read", async (surface) => {
    const replacement = await replacementWiki();
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    state.beforePageRead = async () => {
      reading.resolve();
      await resume.promise;
    };
    const request = await citationRequest("auth");
    const response = surface === "Page" ? WikiPage(request) : generateMetadata(request);
    try {
      await Promise.race([
        reading.promise,
        response.then(() => { throw new Error("The request finished before reaching the Page read"); }),
      ]);
      await replacement.moveIn();
    } finally {
      resume.resolve();
    }

    if (surface === "Page") {
      expect(await response).toMatchObject({ type: AskCitationRefused, props: { reason: CHECKOUT_MOVED_REASON } });
    } else {
      expect(await response).toEqual({ title: "Not opened" });
    }
    expect(state.gitCalls).toEqual([]);
  });

  it.each([
    { surface: "Page", fallback: false },
    { surface: "metadata", fallback: false },
    { surface: "metadata", fallback: true },
  ])("refuses $surface when a replacement is opened and the original restored (corpus fallback: $fallback)", async ({ surface, fallback }) => {
    // Keep other handles out of the wiki while the fallback opens the fixture Page.
    if (fallback) await rm(pagePath(state.target.wikiDir, "broken-citation"));
    const request = await citationRequest(fallback ? `auth--${PAGE_ID}` : "auth");
    state.routingMapMiss = fallback;
    state.fileReplacement = await replacementWiki(fallback ? PAGE_ID : undefined);

    const response = surface === "Page" ? await WikiPage(request) : await generateMetadata(request);

    expect(state.fileReplacement).toBeUndefined();
    if (surface === "Page") {
      expect(response).toMatchObject({ type: AskCitationRefused, props: { reason: CHECKOUT_MOVED_REASON } });
    } else {
      expect(response).toEqual({ title: "Not opened" });
    }
    const token = await readCheckoutToken(PROJECT_ID, state.target);
    expect(token).toBe((await request.searchParams)[ASK_CHECKOUT_PARAM]);
  });

  it("refuses a replacement wiki without writing its Routing map", async () => {
    const replacement = await replacementWiki(PAGE_ID);
    const request = await citationRequest(`other-checkout--${PAGE_ID}`);
    state.beforePageRead = replacement.moveIn;

    expect(await generateMetadata(request)).toEqual({ title: "Not opened" });
    expect(await readdir(state.target.wikiDir)).toEqual(["auth.mdx"]);
  });

  it("keeps the Routing map read-only when a citation opens a Page", async () => {
    const { wikiDir } = state.target;
    await writePage("auth", AUTH.replace("---\n", `---\nid: ${PAGE_ID}\n`), { wikiDir, overwrite: true });
    const request = await citationRequest(`auth--${PAGE_ID}`);

    expect(await WikiPage(request)).toMatchObject({ type: ReaderShell });
    expect((await readdir(wikiDir)).sort()).toEqual(["auth.mdx", "broken-citation.mdx"]);
  });
});

describe("WikiPage malformed reader boundary", () => {
  it("returns the repair view before real React content can render, with no git work", async () => {
    const result = await open("broken-citation");

    expect(result.type).toBe(MalformedPageView);
    expect(result.props).toEqual({
      slug: "broken-citation",
      source: MALFORMED,
      errors: [expect.stringContaining('<Citation>: missing required "path" attribute')],
    });
    // A Page that will not render opens no placement and reads no freshness.
    expect(state.gitCalls).toEqual([]);
  });
});

describe("WikiPage freshness", () => {
  it("hands the shell one freshness read, on the placement the request opened", async () => {
    const result = await open("auth");

    expect(result.type).toBe(ReaderShell);
    expect(result.props).toMatchObject({
      slug: "auth",
      read: {
        // Lag counts c2, the one trunk commit after the anchor on the cited file.
        lag: { kind: "known", commits: 1 },
        basis: `main@${c2.slice(0, 12)}`,
        identityError: null,
      },
    });
  });

  it("takes HEAD from the placement the verdict read, never from a second rev-parse", async () => {
    // A second probe would see a commit the placement never did.
    state.git = { ...git(), headSha: async () => answered("f".repeat(40)) };

    const result = await open("auth");

    // At the basis label's length, as the drift dashboard prints HEAD.
    expect(result.props.currentHeadSha).toBe(c2.slice(0, 12));
  });

  it("renders the Page with no HEAD and no Lag when git cannot answer", async () => {
    // Freshness never blocks the read: an unreadable clone is "unknown".
    state.git = createFakeGit({});

    const result = await open("auth");

    expect(result.type).toBe(ReaderShell);
    expect(result.props).toMatchObject({
      slug: "auth",
      currentHeadSha: null,
      read: { lag: { kind: "unknown" }, basis: null },
    });
  });

  it("renders the Page with no HEAD and no verdict when placement cannot open", async () => {
    state.git = {
      ...git(),
      repoFacts: async () => {
        throw new Error("no git");
      },
    };

    const result = await open("auth");

    expect(result.type).toBe(ReaderShell);
    expect(result.props).toMatchObject({ slug: "auth", currentHeadSha: null, read: null });
  });
});
