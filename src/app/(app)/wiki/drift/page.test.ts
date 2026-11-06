/**
 * The drift dashboard route reads HEAD, Lag and the basis label from the one
 * Evidence placement its sweep opened (ADR-0059), so the rows, the cache key
 * they were served under, the Lag figures and the header name one set of
 * refs. A second read of HEAD, or a Lag pass that resolved its own trunk, could
 * each land on a commit the others never saw.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemGit } from "@/lib/git";
import type { PageDriftDetail } from "@/lib/drift/check";
import { fixedPlacement, type TrunkBasis } from "@/lib/wiki/placement/evidence-placement";
import { lagUnknown } from "@/lib/wiki/freshness/lag";
import { UNPLACED } from "@/lib/wiki/placement/placement-summary";

const deps = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  sweepDrift: vi.fn(),
  measureWikiLag: vi.fn(),
  readTrunkBasis: vi.fn(),
  dashboard: vi.fn(() => null),
}));

vi.mock("@/lib/wiki/store/target", () => ({ resolveAppWikiTarget: deps.resolveTarget }));
vi.mock("@/lib/wiki/freshness/sweep", () => ({ sweepDrift: deps.sweepDrift }));
vi.mock("@/lib/wiki/freshness/lag-trunk", () => ({
  measureWikiLag: deps.measureWikiLag,
  readTrunkBasis: deps.readTrunkBasis,
}));
vi.mock("@/lib/wiki/reader/page-graph", () => ({
  checkPageGraph: vi.fn(async () => ({ dangling: [], orphans: [] })),
}));
vi.mock("@/lib/wiki/store/format-health", () => ({ checkAllPagesFormat: vi.fn(async () => []) }));
vi.mock("@/lib/wiki/store/wiki-index", () => ({ loadWikiPagesCached: vi.fn(async () => []) }));
vi.mock("@/lib/wiki/placement/policy", () => ({
  resolveFreshnessThresholds: vi.fn(async () => ({ staleRatio: 0.5, lag: 40 })),
}));
vi.mock("@/components/wiki/drift-dashboard", () => ({ DriftDashboard: deps.dashboard }));
vi.mock("@/lib/wiki/store/page-location-server", () => ({ effectiveWikiLabelBase: vi.fn(() => ".codewiki") }));

import DriftPage from "./page";

const HEAD = "1234567890abcdef1234567890abcdef12345678";
const TIP = "abcdef0123456789abcdef0123456789abcdef01";

const basis: TrunkBasis = {
  trunk: "main",
  kind: "tracking",
  ref: "origin/main",
  fullRef: "refs/remotes/origin/main",
  tip: TIP,
  unpushed: null,
  label: `origin/main@${TIP.slice(0, 12)}`,
};

const row: PageDriftDetail = {
  id: "PAGE_A",
  slug: "a",
  title: "A",
  type: "module",
  role: "content",
  generated_at_sha: "abcdef0",
  verified_at_sha: null,
  state: "fresh",
  refs: [],
  placement: UNPLACED,
};

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("DriftPage", () => {
  it("takes HEAD, Lag and the basis label from the placement the sweep opened", async () => {
    const headSha = vi.spyOn(systemGit, "headSha");
    const placement = fixedPlacement(undefined, { cwd: "/repo", head: HEAD, basis });
    const order = { trunk: "main", basis, tip: TIP, commits: [], position: new Map(), truncated: false };
    const reading = { trunk: "main", ref: basis.ref, label: basis.label, tip: TIP };
    deps.resolveTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
    deps.sweepDrift.mockResolvedValue({ ok: true, paths: [], pages: [row], placement });
    deps.measureWikiLag.mockResolvedValue({
      order,
      lag: new Map([["a", { kind: "known", commits: 3, spanMs: 0, anchoredAt: 1 }]]),
      basis,
      failure: null,
    });
    deps.readTrunkBasis.mockResolvedValue(reading);

    const result = (await DriftPage()) as { props: Record<string, unknown> };

    expect(deps.measureWikiLag).toHaveBeenCalledWith({
      placement,
      pages: [{ key: "a", anchor: "abcdef0", files: [] }],
    });
    expect(deps.readTrunkBasis).toHaveBeenCalledWith(placement, order);
    // HEAD as placement read it, never a second probe that could see a newer commit.
    expect(headSha).not.toHaveBeenCalled();
    expect(result.props).toMatchObject({
      headSha: HEAD.slice(0, 12),
      trunk: reading,
      basisFailure: null,
      pages: [expect.objectContaining({ slug: "a", verdict: expect.objectContaining({ lag: expect.objectContaining({ commits: 3 }) }) })],
    });
  });

  it("counts no Lag and names no HEAD or basis when the sweep itself failed", async () => {
    // No sweep, no placement: nothing may resolve a trunk or probe HEAD of its own.
    const headSha = vi.spyOn(systemGit, "headSha");
    deps.resolveTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
    deps.sweepDrift.mockResolvedValue({ ok: false, code: "no-git", message: "git is unavailable." });

    const result = (await DriftPage()) as { props: Record<string, unknown> };

    expect(deps.measureWikiLag).not.toHaveBeenCalled();
    expect(deps.readTrunkBasis).not.toHaveBeenCalled();
    expect(headSha).not.toHaveBeenCalled();
    expect(result.props).toMatchObject({ headSha: null, trunk: null, pages: [] });
  });

  it("names no HEAD and no basis when placement could read neither", async () => {
    const placement = fixedPlacement();
    deps.resolveTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
    deps.sweepDrift.mockResolvedValue({ ok: true, paths: [], pages: [], placement });
    deps.measureWikiLag.mockResolvedValue({ order: null, lag: new Map(), basis: null, failure: null });
    deps.readTrunkBasis.mockResolvedValue(null);

    const result = (await DriftPage()) as { props: Record<string, unknown> };

    expect(deps.readTrunkBasis).toHaveBeenCalledWith(placement, null);
    expect(result.props).toMatchObject({ headSha: null, trunk: null, basisFailure: null, pages: [] });
  });

  it("hands the strip why there is no basis, in Lag's own words", async () => {
    // A CODEWIKI_TRUNK_REMOTE naming a remote this clone lacks: the fix is to
    // correct the variable, which "no Trunk history" alone would never say.
    const configError =
      "CODEWIKI_TRUNK_REMOTE names the remote \"upstream\", but this clone has no " +
      "refs/remotes/upstream/main. Fetch that remote, or unset CODEWIKI_TRUNK_REMOTE.";
    const failure = lagUnknown("no-trunk", { configError });
    const placement = fixedPlacement(undefined, { cwd: "/repo", head: HEAD });
    deps.resolveTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
    deps.sweepDrift.mockResolvedValue({ ok: true, paths: [], pages: [row], placement });
    deps.measureWikiLag.mockResolvedValue({
      order: null,
      lag: new Map([["a", failure]]),
      basis: null,
      failure,
    });
    deps.readTrunkBasis.mockResolvedValue(null);

    const result = (await DriftPage()) as { props: Record<string, unknown> };

    expect(result.props).toMatchObject({ trunk: null, basisFailure: failure.reason });
    expect(failure.reason).toContain(configError);
  });
});
