/**
 * One Page, one Drift state — across every surface that reports one (COD-167).
 *
 * Before the coarse policy moved inside the roll-up, each surface passed (or
 * silently omitted) its own `coarse` boolean: the sweep behind the sidebar and
 * the drift dashboard said `coarse: fm.type === "overview"`, while the reader
 * and the drift route passed nothing at all and got the fine-grained
 * roll-up. An Area Page with an edited citation therefore showed a green dot in
 * the sidebar and an amber banner in the reader, at the same moment, for the
 * same page.
 *
 * These tests pin the agreement rather than any one surface's answer: the same
 * fixture is read through every entry point and the states must match.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFakeGit } from "@/test/fake-git";
import { type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { fixedPlacement } from "@/test/fixed-placement";
import { readPage } from "@/lib/wiki/store/read";
import { driftDashboardPages } from "./drift-payload";
import { summarizeWikiFreshness } from "./freshness-summary";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/placement/policy";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { captureReferenceHashes } from "@/lib/drift/capture";
import { checkDriftForPaths } from "./affected";
import { checkAllPagesDetailed, checkPageDrift } from "@/lib/drift/check";
import type { RefStatus } from "@/lib/drift/classify";
import { scratchDir } from "@/test/scratch-dir";

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}
`;

const CITED = "src/auth.ts";

describe("every Drift surface reports one state per Page (COD-167)", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await scratchDir("rollup-consistency-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, CITED), TS_FILE, "utf8");
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  /** A page citing `login`, with its Reference hashes captured from the file
   *  as it stands — so it starts Fresh and only the edit below moves it. */
  async function writePage(
    slug: string,
    frontmatter: { type: string; role?: string },
  ) {
    const source = [
      "---",
      `id: ${slug.toUpperCase().replace(/-/g, "")}`,
      `title: ${slug}`,
      `type: ${frontmatter.type}`,
      ...(frontmatter.role ? [`role: ${frontmatter.role}`] : []),
      "generated_at_sha: abc1234",
      "references:",
      "  - kind: symbol",
      `    path: ${CITED}`,
      "    symbol: login",
      "---",
      "",
      `# ${slug}`,
      "",
    ].join("\n");
    await writeFile(join(wikiDir, `${slug}.mdx`), await captureReferenceHashes(source, cwd), "utf8");
  }

  /** Edit the cited symbol's body: every Reference goes per-citation `stale`,
   *  which is the one status the coarse policy treats differently. */
  async function editCitedSymbol() {
    await writeFile(
      join(cwd, CITED),
      TS_FILE.replace("user.length > 0", "user.length > 1"),
      "utf8",
    );
  }

  /**
   * The same page, read through each surface that reports a Page-level state.
   * `checkPageDrift` is what the reader (`wiki/[slug]`) and the drift route
   * call; `checkAllPagesDetailed` backs the sidebar and the drift dashboard;
   * `checkDriftForPaths` backs the Live endpoint's `check_drift`, which
   * counts a Page it could not compare at all instead of listing it.
   *
   * Every surface places against the one `placement`, as one request would.
   */
  async function statesForEverySurface(
    slug: string,
    placement: EvidencePlacement = fixedPlacement(),
  ): Promise<Record<string, RefStatus | "checkout-behind">> {
    const git = createFakeGit({ changedFiles: [CITED], headSha: "head5678" });
    const raw = await readPage(slug, wikiDir);
    const frontmatter = splitPage(raw!.source)!.frontmatter;

    const reader = await checkPageDrift(frontmatter, { cwd, placement }, { git });
    const sweep = await checkAllPagesDetailed({ cwd, wikiDir }, placement, { git });
    const live = await checkDriftForPaths({ cwd, wikiDir }, [CITED], { git, placement });
    if (!live.ok) throw new Error(`live endpoint failed: ${live.message}`);
    const listed = live.pages.find((page) => page.slug === slug);

    return {
      reader: reader.state,
      sweep: sweep.find((row) => row.slug === slug)!.state,
      live: listed ? listed.state : live.checkoutBehind > 0 ? "checkout-behind" : "unknown",
    };
  }

  it("agrees that an Area Page with an edited citation is Fresh", async () => {
    await writePage("payments-area", { type: "overview", role: "area" });
    await editCitedSymbol();

    // Coarse: the Area root loosely cites many files, so an edit is not news.
    expect(await statesForEverySurface("payments-area")).toEqual({
      reader: "fresh",
      sweep: "fresh",
      live: "fresh",
    });
  });

  it("agrees that a content Page with the same edited citation is Stale", async () => {
    await writePage("payments-detail", { type: "module", role: "content" });
    await editCitedSymbol();

    expect(await statesForEverySurface("payments-detail")).toEqual({
      reader: "stale",
      sweep: "stale",
      live: "stale",
    });
  });

  it("agrees on a legacy overview Page with no stamped role", async () => {
    // ADR-0032's migration window: `roleOf` infers `area`, so an unstamped
    // page must behave exactly as it did when `type === "overview"` was the
    // test — and must do so on every surface, which it previously did not.
    await writePage("legacy-overview", { type: "overview" });
    await editCitedSymbol();

    expect(await statesForEverySurface("legacy-overview")).toEqual({
      reader: "fresh",
      sweep: "fresh",
      live: "fresh",
    });
  });

  it("carries the Role the roll-up resolved on each sweep row, inferred or stamped", async () => {
    // The summary sets Area Pages apart by this Role (ADR-0041/0048). A sweep
    // that echoed the stamped `role` instead would leave a legacy overview's
    // null, and its coarse, loosely-cited Lag would land in the content
    // Pages' headline figures while its state still read as an Area's.
    await writePage("payments-area", { type: "overview", role: "area" });
    await writePage("legacy-overview", { type: "overview" });
    await writePage("payments-detail", { type: "module", role: "content" });
    await editCitedSymbol();

    const git = createFakeGit({ changedFiles: [CITED], headSha: "head5678" });
    const sweep = await checkAllPagesDetailed({ cwd, wikiDir }, fixedPlacement(), { git });
    const roleOf = (slug: string) => sweep.find((row) => row.slug === slug)?.role;
    expect(roleOf("payments-area")).toBe("area");
    expect(roleOf("legacy-overview")).toBe("area");
    expect(roleOf("payments-detail")).toBe("content");

    const rows = driftDashboardPages(sweep, {
      lag: new Map(),
      thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
    });
    const summary = summarizeWikiFreshness(rows, { tipAt: null });
    expect(summary.areas.citingPages).toBe(2);
    expect(summary.citingPages).toBe(1);
  });

  it("agrees that structural breakage is loud even on an Area Page", async () => {
    await writePage("broken-area", { type: "overview", role: "area" });
    // Remove the cited symbol outright: `broken` is never softened.
    await writeFile(join(cwd, CITED), "export function other(): void {}\n", "utf8");

    expect(await statesForEverySurface("broken-area")).toEqual({
      reader: "broken",
      sweep: "broken",
      live: "broken",
    });
  });

  it("agrees that a Checkout-behind Page is not compared, even with its citation gone", async () => {
    await writePage("ahead-of-checkout", { type: "module", role: "content" });
    // Compared, this would read Broken; the Page's anchor is newer than HEAD.
    await writeFile(join(cwd, CITED), "export function other(): void {}\n", "utf8");
    const behind = fixedPlacement((value) =>
      value === "abc1234"
        ? { class: "newer", full: `abc1234${"0".repeat(33)}`, line: "tracking" }
        : { class: "line", full: value, line: "local" },
    );

    expect(await statesForEverySurface("ahead-of-checkout", behind)).toEqual({
      reader: "unknown",
      sweep: "unknown",
      live: "checkout-behind",
    });
  });
});
