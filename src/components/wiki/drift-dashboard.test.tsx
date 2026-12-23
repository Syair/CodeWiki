import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RefreshRunSnapshot } from "@/lib/wiki/refresh/refresh-run";
import { driftDashboardPages } from "@/lib/wiki/freshness/drift-payload";
import { summarizeWikiFreshness, type TrunkBasisReading } from "@/lib/wiki/freshness/freshness-summary";
import { remedyInstruction, type PagePlacementSummary } from "@/lib/wiki/placement/placement-summary";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/placement/policy";
import type { RefDrift, RefStatus } from "@/lib/drift/check";
import { notComparedReason } from "@/lib/drift/classify";
import { mayRefresh } from "@/lib/wiki/freshness/freshness-verdict";
import { selectSweep } from "@/lib/wiki/freshness/sweep-selection";
import { DriftDashboard } from "./drift-dashboard";
import { CONFIRM_FROM_THE_PAGE } from "@/lib/wiki/placement/checkout-refusal";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
const refreshApi = vi.hoisted(() => ({
  read: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
vi.mock("./agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("./use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ selection: { model: "gpt-5.6-sol", effort: "medium" } }),
  };
});
vi.mock("./graph-health", () => ({ GraphHealthSection: () => null }));
vi.mock("./malformed-section", () => ({ MalformedSection: () => null }));
vi.mock("@/lib/wiki/refresh/page-refresh-client", () => ({
  // The run client answers ActionResults; the cases state the route's bodies.
  pageBatchRefreshClient: {
    read: async () => ({ ok: true, data: await refreshApi.read() }),
    start: (body: unknown) => refreshApi.start(body),
    cancel: async () => ({ ok: true, data: await refreshApi.cancel() }),
  },
}));

function activeRun(): RefreshRunSnapshot {
  const now = new Date().toISOString();
  return {
    id: "refresh-1",
    projectPath: "/repo",
    phase: "running",
    pages: [
      { slug: "alpha", status: "running" },
      { slug: "beta", status: "queued" },
    ],
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    startedAt: now,
    updatedAt: now,
    lastActivityAt: now,
    heartbeatAt: now,
  };
}

/** A full clone on its trunk: every evidence value placed, none newer. */
const PLACED: PagePlacementSummary = { trunk: "main", newer: [], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false };

const staleRef = {
  ref: { kind: "file" as const, path: "src/a.ts" },
  status: "stale" as const,
  reason: "changed",
};

function freshRefs(count: number): RefDrift[] {
  return Array.from({ length: count }, (_, index) => ({
    ref: { kind: "file" as const, path: `src/fresh-${index}.ts` },
    status: "fresh" as const,
    reason: "unchanged",
  }));
}

const pages = driftDashboardPages(
  [
    {
      id: "page-alpha",
      slug: "alpha",
      title: "Alpha",
      type: "area",
      role: "content" as const,
      generated_at_sha: "abc123",
      verified_at_sha: null,
      state: "stale" as const,
      refs: [staleRef],
      placement: PLACED,
    },
    {
      id: "page-beta",
      slug: "beta",
      title: "Beta",
      type: "area",
      role: "content" as const,
      generated_at_sha: "abc123",
      verified_at_sha: null,
      state: "stale" as const,
      refs: [staleRef],
      placement: PLACED,
    },
  ],
  {
    lag: new Map([
      ["alpha", { kind: "known", commits: 4, spanMs: 86_400_000, anchoredAt: 1 }],
      ["beta", { kind: "known", commits: 1, spanMs: 86_400_000, anchoredAt: 1 }],
    ]),
    thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
  },
);

const trunk: TrunkBasisReading = {
  trunk: "main",
  ref: "main",
  label: `main@${"786f4bb".padEnd(12, "0")}`,
  tip: "786f4bb".padEnd(40, "0"),
  tipAt: Date.UTC(2026, 8, 20),
  measuredAt: Date.UTC(2026, 8, 21),
  unpushed: null,
  local: { tip: "786f4bb".padEnd(40, "0") },
  tracking: null,
  facts: [],
  identityError: null,
};
const summary = summarizeWikiFreshness(pages, { tipAt: trunk.tipAt });

beforeEach(() => {
  refreshApi.read.mockResolvedValue({ run: activeRun() });
  router.refresh.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("DriftDashboard refresh progress", () => {
  it("reloads totals once after a live batch finishes and never on a historical result", async () => {
    const finished = {
      ...activeRun(), phase: "complete",
      pages: [
        { slug: "alpha", status: "done", result: {
          status: "updated", slug: "alpha", url: "/wiki/alpha", attempts: 1, editsApplied: 1,
          anchor: { sha: "abc123", trunk: "main", ref: "main" },
        } },
        { slug: "beta", status: "done", result: { status: "busy" } },
      ],
    } satisfies RefreshRunSnapshot;
    refreshApi.read.mockResolvedValueOnce({ run: activeRun() }).mockResolvedValue({ run: finished });
    const view = <DriftDashboard pages={pages} graph={{ dangling: [], orphans: [] }} malformed={[]} headSha="abc123" summary={summary} trunk={trunk} />;
    const live = render(view);
    await screen.findByRole("region", { name: "Page refresh progress" });
    expect(router.refresh).not.toHaveBeenCalled();
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1), { timeout: 4_000 });
    live.unmount();
    render(view);
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalledTimes(3));
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("restores the active server run after the dashboard remounts", async () => {
    const props = {
      pages,
      graph: { dangling: [], orphans: [] },
      malformed: [],
      headSha: "abc123",
      summary,
      trunk,
    };
    const first = render(<DriftDashboard {...props} />);

    const firstProgress = await screen.findByRole("region", {
      name: "Page refresh progress",
    });
    expect(within(firstProgress).getByText(/0 of 2 Pages finished/)).toBeVisible();
    expect(within(firstProgress).getByText(/1 running/)).toBeVisible();
    expect(within(firstProgress).getByText(/1 queued/)).toBeVisible();
    expect(within(firstProgress).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "0",
    );

    first.unmount();
    render(<DriftDashboard {...props} />);

    await waitFor(() => expect(refreshApi.read).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole("region", { name: "Page refresh progress" }),
    ).toBeVisible();
    expect(screen.getByText("refreshing…")).toBeVisible();
    expect(screen.getByText("queued")).toBeVisible();
  });

  it("shows a needs-clean-source refusal on its row, in the refusal's own words", async () => {
    const message =
      "src/a.ts has uncommitted changes under a stale citation, so a refresh would " +
      "describe code the anchor commit does not contain.";
    refreshApi.read.mockResolvedValue({
      run: {
        ...activeRun(),
        phase: "complete",
        pages: [
          {
            slug: "alpha",
            status: "done",
            result: { status: "needs-clean-source", slug: "alpha", paths: ["src/a.ts"], message },
          },
          { slug: "beta", status: "done", result: { status: "busy" } },
        ],
      } satisfies RefreshRunSnapshot,
    });
    render(
      <DriftDashboard
        pages={pages}
        graph={{ dangling: [], orphans: [] }}
        malformed={[]}
        headSha="abc123"
        summary={summary}
        trunk={trunk}
      />,
    );

    const row = (await screen.findByText(message)).closest("li");
    expect(row).not.toBeNull();
    expect(within(row!).getByRole("link", { name: "Alpha" })).toBeVisible();
    expect(screen.queryByText(/was not found/)).toBeNull();
    expect(screen.getByText("Another wiki write is in progress. Try again shortly.")).toBeVisible();
  });

  it("shows each Checkout refusal of the batch preflight on its row, per code", async () => {
    // The batch refuses a Page before its Agent is paid; a batch
    // takes no Missing-evidence confirmation, so an evidence-missing row says
    // where one is taken: from the Page.
    const refusal = (slug: string, code: string, remedy: string, readAt: number | null) => ({
      status: "needs-checkout-remedy" as const,
      slug,
      code,
      remedy,
      values: ["c0ffee1"],
      readAt,
      message: `${slug}: the refusal's own words, which end with its instruction. Nothing was written.`,
    });
    const three = driftDashboardPages(
      ["behind", "shallow", "missing"].map((slug) => ({
        id: `page-${slug}`,
        slug,
        title: slug,
        type: "module",
        role: "content" as const,
        generated_at_sha: "abc123",
        verified_at_sha: null,
        state: "stale" as const,
        refs: [staleRef],
        placement: PLACED,
      })),
      {
        lag: new Map(
          ["behind", "shallow", "missing"].map((slug) => [
            slug,
            { kind: "known" as const, commits: 1, spanMs: 86_400_000, anchoredAt: 1 },
          ]),
        ),
        thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
      },
    );
    refreshApi.read.mockResolvedValue({
      run: {
        ...activeRun(),
        phase: "complete",
        pages: [
          { slug: "behind", status: "done", result: refusal("behind", "checkout-behind", "pull", null) },
          {
            slug: "shallow",
            status: "done",
            result: refusal("shallow", "shallow-history", "fetch-full-history", null),
          },
          {
            slug: "missing",
            status: "done",
            result: refusal("missing", "evidence-missing", "fetch-then-confirm", 1_790_000_000_000),
          },
        ],
      } as RefreshRunSnapshot,
    });
    render(
      <DriftDashboard
        pages={three}
        graph={{ dangling: [], orphans: [] }}
        malformed={[]}
        headSha="abc123"
        summary={summarizeWikiFreshness(three, { tipAt: trunk.tipAt })}
        trunk={trunk}
      />,
    );

    const row = async (slug: string) => {
      const item = (await screen.findByRole("link", { name: slug })).closest("li");
      if (!item) throw new Error(`no row for ${slug}`);
      return item;
    };
    const words = (slug: string) =>
      `${slug}: the refusal's own words, which end with its instruction. Nothing was written.`;
    expect(await within(await row("behind")).findByText(words("behind"))).toBeVisible();
    expect(within(await row("shallow")).getByText(words("shallow"))).toBeVisible();
    expect(
      within(await row("missing")).getByText(`${words("missing")} ${CONFIRM_FROM_THE_PAGE}`),
    ).toBeVisible();
    expect(screen.queryByText(new RegExp(`${words("behind")} ${CONFIRM_FROM_THE_PAGE}`))).toBeNull();
    expect(screen.queryByText(/not found/)).toBeNull();
  });
});


/**
 * Drift reads the working tree at HEAD; Lag counts the Trunk basis up to its
 * tip. The header must never claim Lag was measured at HEAD when
 * those are different commits, as they are on any feature branch, and it
 * names the basis by its label, as every figure counted on it does.
 */
describe("DriftDashboard measured-at header", () => {
  const base = {
    pages,
    graph: { dangling: [], orphans: [] },
    malformed: [],
    summary,
  };

  it("names HEAD and the basis apart when they differ", async () => {
    render(<DriftDashboard {...base} headSha="784ade4f0a1b" trunk={trunk} />);

    expect(
      screen.getByText(
        "wiki-wide freshness · drift at HEAD 784ade4f0a1b · Lag at main@786f4bb00000",
      ),
    ).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("names the tip by the basis label, the ref that held it", async () => {
    // A tracking basis: origin/main's tip, which a stale local main never held.
    const tip = "abc1234".padEnd(40, "0");
    const tracking = { ...trunk, ref: "origin/main", label: `origin/main@${tip.slice(0, 12)}`, tip };
    render(<DriftDashboard {...base} headSha="784ade4f0a1b" trunk={tracking} />);

    expect(
      screen.getByText(
        "wiki-wide freshness · drift at HEAD 784ade4f0a1b · Lag at origin/main@abc123400000",
      ),
    ).toBeVisible();
    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText("origin/main@abc123400000")).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("names one commit when HEAD is the basis tip, however HEAD is abbreviated", async () => {
    const { unmount } = render(<DriftDashboard {...base} headSha="786f4bb00000" trunk={trunk} />);
    expect(screen.getByText("wiki-wide freshness at main@786f4bb00000 (HEAD)")).toBeVisible();
    unmount();

    render(<DriftDashboard {...base} headSha="786f4bb" trunk={trunk} />);
    expect(screen.getByText("wiki-wide freshness at main@786f4bb00000 (HEAD)")).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("falls back to HEAD alone when there is no trunk history", async () => {
    render(<DriftDashboard {...base} headSha="784ade4f0a1b" trunk={null} />);

    expect(screen.getByText("wiki-wide freshness at HEAD 784ade4f0a1b")).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Wiki freshness summary" })).getByText(
        /No Trunk history/,
      ),
    ).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("names a clone of another repository's one configuration error in place of the basis label", async () => {
    // code.root: every figure counted here is another repository's.
    const identityError =
      "CODEWIKI_TARGET (/work/other) is not the code repository this wiki documents.";
    render(
      <DriftDashboard {...base} headSha="784ade4f0a1b" trunk={{ ...trunk, identityError }} />,
    );

    expect(
      screen.getByText(`wiki-wide freshness at HEAD 784ade4f0a1b · ${identityError}`),
    ).toBeVisible();
    expect(screen.queryByText(new RegExp(`Lag at ${trunk.label}`))).toBeNull();
    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText(identityError)).toBeVisible();
    expect(within(strip).queryByText(trunk.label)).toBeNull();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("names it in the header too when there is no basis to carry it", async () => {
    // A clone of another repository whose own trunk has another name has no
    // Trunk basis; the strip gets the error as the basis failure.
    const identityError =
      "CODEWIKI_TARGET (/work/other) is not the code repository this wiki documents.";
    render(
      <DriftDashboard
        {...base}
        headSha="784ade4f0a1b"
        trunk={null}
        basisFailure={identityError}
        identityError={identityError}
      />,
    );

    expect(
      screen.getByText(`wiki-wide freshness at HEAD 784ade4f0a1b · ${identityError}`),
    ).toBeVisible();
    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText(identityError)).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("prints the same basis label in the header and the strip", async () => {
    render(<DriftDashboard {...base} headSha="784ade4f0a1b" trunk={trunk} />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText(trunk.label)).toBeVisible();
    expect(screen.getByText(new RegExp(`Lag at ${trunk.label}$`))).toBeVisible();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });

  it("renders the summary strip above the drift chips", async () => {
    render(<DriftDashboard {...base} headSha="784ade4f0a1b" trunk={trunk} />);

    const strip = screen.getByRole("region", { name: "Wiki freshness summary" });
    expect(within(strip).getByText("2 of 2")).toBeVisible();
    const chip = screen.getByRole("button", { name: "2 stale" });
    expect(
      strip.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());
  });
});

/**
 * Refresh from here is offered exactly to Stale Pages under no Checkout
 * remedy: today's Stale set minus remedy Pages, and minus Pages
 * read in a clone that failed the wiki's code.root check, whose
 * every stamp Publication refuses. Not to every Page whose verdict permits
 * refresh, which a Fresh or drift-unknown verdict does.
 */
describe("DriftDashboard Refresh eligibility", () => {
  /** HEAD is older than this value: placement put it newer, so pull. */
  const PULL: PagePlacementSummary = {
    trunk: "main",
    newer: ["c0ffee1"],
    shallow: [],
    missing: [],
    incomplete: false,
    codeRootUnverifiable: false,
    wrongRepository: false,
  };
  /** Read in a clone of another repository: every value unknown, no remedy. */
  const WRONG: PagePlacementSummary = { ...PLACED, incomplete: true, wrongRepository: true };
  const lag = { kind: "known" as const, commits: 1, spanMs: 86_400_000, anchoredAt: 1 };
  const row = (
    slug: string,
    state: RefStatus,
    refs: RefDrift[],
    placement: PagePlacementSummary = PLACED,
  ) => ({
    id: `page-${slug}`,
    slug,
    title: slug,
    type: "module",
    role: "content" as const,
    generated_at_sha: "abc1234",
    verified_at_sha: null,
    state,
    refs,
    placement,
  });
  const mixed = driftDashboardPages(
    [
      row("fresh-page", "fresh", [{ ref: { kind: "file", path: "src/f.ts" }, status: "fresh", reason: "unchanged" }]),
      row("unknown-page", "unknown", [
        { ref: { kind: "file", path: "src/u.ts" }, status: "unknown", reason: "file too large" },
      ]),
      row("stale-behind", "stale", [staleRef], PULL),
      row("stale-plain", "stale", [staleRef]),
      row("stale-elsewhere", "stale", [staleRef], WRONG),
      // One citation of ten changed at low Lag: the verdict recommends refresh.
      row("stale-small", "stale", [staleRef, ...freshRefs(9)]),
    ],
    {
      lag: new Map(
        ["fresh-page", "unknown-page", "stale-behind", "stale-plain", "stale-elsewhere", "stale-small"].map((slug) => [
          slug,
          lag,
        ]),
      ),
      thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
    },
  );

  function renderMixed() {
    render(
      <DriftDashboard
        pages={mixed}
        graph={{ dangling: [], orphans: [] }}
        malformed={[]}
        headSha="784ade4f0a1b"
        summary={summarizeWikiFreshness(mixed, { tipAt: trunk.tipAt })}
        trunk={trunk}
      />,
    );
  }

  function rowOf(slug: string): HTMLElement {
    const item = screen.getByRole("link", { name: slug }).closest("li");
    if (!item) throw new Error(`no row for ${slug}`);
    return item;
  }

  beforeEach(() => {
    // No run in flight, so every row's own button is on offer.
    refreshApi.read.mockResolvedValue({ run: null });
  });

  it("reads its rows' eligibility off the verdicts", () => {
    const verdicts = Object.fromEntries(mixed.map((page) => [page.slug, page.verdict]));
    // No changed citation, or one Drift could not compare: Refresh cannot run.
    expect(mayRefresh(verdicts["fresh-page"])).toBe(false);
    expect(mayRefresh(verdicts["unknown-page"])).toBe(false);
    // Every citation changed: regeneration is advised, Refresh stays offered.
    expect(verdicts["stale-plain"].recommended).toBe("regenerate");
    expect(mayRefresh(verdicts["stale-plain"])).toBe(true);
    expect(verdicts["stale-small"].recommended).toBe("refresh");
    expect(verdicts["stale-behind"].remedy).toBe("pull");
    expect(verdicts["stale-plain"].remedy).toBeNull();
    // No remedy either, yet nothing offered: the fix is the clone's configuration.
    expect(verdicts["stale-elsewhere"]).toMatchObject({
      remedy: null,
      recommended: null,
      alternates: [],
      wrongRepository: true,
    });
  });

  it("shows no Refresh on a Fresh row, a drift-unknown row, a remedy row or another repository's row", async () => {
    renderMixed();
    await waitFor(() => expect(refreshApi.read).toHaveBeenCalled());

    for (const slug of ["fresh-page", "unknown-page", "stale-behind", "stale-elsewhere"]) {
      expect(within(rowOf(slug)).queryByRole("button", { name: "Refresh" })).toBeNull();
    }
    // The remedy row names its remedy instead, with the verdict's reason.
    const remedy = within(rowOf("stale-behind")).getByText("pull first");
    expect(remedy).toHaveAttribute("title", mixed[2].verdict.reason);
  });

  it("shows Refresh on a Stale row with no remedy, whatever its verdict recommends", async () => {
    renderMixed();

    for (const slug of ["stale-plain", "stale-small"]) {
      const button = await within(rowOf(slug)).findByRole("button", { name: "Refresh" });
      await waitFor(() => expect(button).toBeEnabled());
      expect(within(rowOf(slug)).queryByText("pull first")).toBeNull();
    }
  });

  it("lists only the Pages in the state picked, and all of them again on All", async () => {
    renderMixed();
    const user = userEvent.setup();
    const titles = () => mixed.map((page) => page.slug).filter((slug) => screen.queryByRole("link", { name: slug }));

    await user.click(screen.getByRole("button", { name: "1 unknown" }));
    expect(screen.getByRole("button", { name: "1 unknown" })).toHaveAttribute("aria-pressed", "true");
    expect(titles()).toEqual(["unknown-page"]);
    expect(screen.getByRole("button", { name: "0 broken" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: `All ${mixed.length}` }));
    expect(titles()).toHaveLength(mixed.length);
  });

  it("sends a Stale row whose verdict recommends regeneration to its Page", () => {
    renderMixed();
    expect(within(rowOf("stale-plain")).getByRole("link", { name: "Regenerate…" })).toBeVisible();
    for (const slug of ["stale-small", "stale-behind", "fresh-page"]) {
      expect(within(rowOf(slug)).queryByRole("link", { name: "Regenerate…" })).toBeNull();
    }
  });

  it("bulk-refreshes exactly the Pages a codewiki sweep selects", async () => {
    refreshApi.start.mockResolvedValue({ ok: false, error: "stop here" });
    renderMixed();

    const swept = selectSweep(mixed).selected.map((page) => page.slug);
    expect(swept).toEqual(["stale-small"]);
    const bulk = await screen.findByRole("button", { name: /^Refresh 1 of 4 stale pages/ });
    await waitFor(() => expect(bulk).toBeEnabled());
    const user = userEvent.setup();
    await user.click(bulk);
    await user.click(screen.getByRole("button", { name: "Yes, refresh 1 page" }));

    await waitFor(() => expect(refreshApi.start).toHaveBeenCalledTimes(1));
    expect(refreshApi.start.mock.calls[0][0]).toMatchObject({ slugs: swept });
  });
});

/**
 * A row under a Checkout remedy says what to do in words any reader
 * can reach, not only in a hover tooltip, and never files a Reference it did
 * not compare under "Changed references".
 */
describe("DriftDashboard remedy rows", () => {
  const behind = { cause: "checkout-behind" as const, value: "location" as const, commit: "c0ffee1" };
  const behindRef: RefDrift = {
    ref: { kind: "file", path: "src/new.ts" },
    status: "unknown",
    reason: notComparedReason(behind),
    notCompared: behind,
  };
  const freshRef: RefDrift = { ref: { kind: "file", path: "src/f.ts" }, status: "fresh", reason: "unchanged" };
  const lag = { kind: "known" as const, commits: 1, spanMs: 86_400_000, anchoredAt: 1 };
  const row = (slug: string, state: RefStatus, refs: RefDrift[], placement: PagePlacementSummary) => ({
    id: `page-${slug}`,
    slug,
    title: slug,
    type: "module",
    role: "content" as const,
    generated_at_sha: "abc1234",
    verified_at_sha: null,
    state,
    refs,
    placement,
  });

  function renderRows(rows: ReturnType<typeof row>[]) {
    const built = driftDashboardPages(rows, {
      lag: new Map(rows.map((r) => [r.slug, lag])),
      thresholds: DEFAULT_FRESHNESS_THRESHOLDS,
    });
    render(
      <DriftDashboard
        pages={built}
        graph={{ dangling: [], orphans: [] }}
        malformed={[]}
        headSha="784ade4f0a1b"
        summary={summarizeWikiFreshness(built, { tipAt: trunk.tipAt })}
        trunk={trunk}
      />,
    );
  }

  function rowOf(slug: string): HTMLElement {
    const item = screen.getByRole("link", { name: slug }).closest("li");
    if (!item) throw new Error(`no row for ${slug}`);
    return item;
  }

  beforeEach(() => {
    refreshApi.read.mockResolvedValue({ run: null });
  });

  it("lists a Checkout-behind reference apart from the changed ones, under the remedy's words", async () => {
    const pull: PagePlacementSummary = { trunk: "main", newer: ["c0ffee1"], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false };
    renderRows([row("behind", "stale", [staleRef, behindRef], pull)]);
    const item = rowOf("behind");
    const instruction = remedyInstruction("pull", "main");

    // Read out with the chip, not left to a hover.
    expect(within(item).getByText("pull first")).toHaveTextContent(`pull first: ${instruction}`);
    const toggle = within(item).getByRole("button", { name: /2 references/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.setup().click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    expect(within(item).getByText(instruction)).toBeVisible();
    const changed = within(item).getByText("Changed references (1)").closest("div");
    const newer = within(item).getByText("Newer than this checkout (1)").closest("div");
    if (!changed || !newer) throw new Error("both groups should render");
    expect(within(changed).getByText("src/a.ts")).toBeVisible();
    expect(within(changed).queryByText("src/new.ts")).toBeNull();
    expect(within(newer).getByText("src/new.ts")).toBeVisible();
    expect(within(newer).getByText(behindRef.reason)).toBeVisible();
  });

  it("words fetch then confirm as a fetch in the main checkout and a confirmation from the Page", async () => {
    // A human confirms missing evidence from the Page's freshness dialog;
    // this list sends no confirmation and offers no Refresh.
    const missing: PagePlacementSummary = { trunk: "main", newer: [], shallow: [], missing: ["f00dfeed0000"], incomplete: false, codeRootUnverifiable: false, wrongRepository: false };
    renderRows([row("missing", "stale", [staleRef], missing)]);
    const item = rowOf("missing");
    const instruction = remedyInstruction("fetch-then-confirm", "main");

    // Or through the common dir where the clone has no main checkout (the
    // user's decision of 2026-09-25); the instruction read out with it says how.
    const step =
      "fetch in the main checkout (or with git --git-dir where there is none), then confirm from the Page";
    const chip = within(item).getByText(step);
    expect(chip).toHaveTextContent(`${step}: ${instruction}`);
    expect(within(item).queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(within(item).queryByText(/first$/)).toBeNull();
    await userEvent.setup().click(within(item).getByRole("button", { name: /1 reference/ }));
    expect(within(item).getByText(instruction)).toBeVisible();
  });

  it("opens the remedy's instruction on a row with no reference to list", async () => {
    // A shallow clone compares every Reference, and here all matched.
    const shallow: PagePlacementSummary = { trunk: "main", newer: [], shallow: ["c0ffee1"], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false };
    renderRows([row("shallow", "fresh", [freshRef], shallow)]);
    const item = rowOf("shallow");

    await userEvent.setup().click(within(item).getByRole("button", { name: "Details" }));
    expect(within(item).getByText(remedyInstruction("fetch-full-history", "main"))).toBeVisible();
    expect(within(item).queryByText(/Changed references/)).toBeNull();
  });
});
