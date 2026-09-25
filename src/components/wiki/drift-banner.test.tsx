import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DriftReport } from "@/lib/drift";
import { notComparedReason } from "@/lib/drift/classify";
import { freshnessVerdict } from "@/lib/wiki/freshness-verdict";
import { lagUnknown, type PageLag } from "@/lib/wiki/lag";
import {
  UNPLACED,
  remedyInstruction,
  type PagePlacementSummary,
} from "@/lib/wiki/placement-summary";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/policy";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
// The repair panel fetches proposals from an API route; these cases only ask
// whether the banner mounts it.
vi.mock("./repair-panel", () => ({ RepairPanel: () => <p>Repair proposals</p> }));

import { DriftBanner } from "./drift-banner";

const drift: DriftReport = {
  state: "stale",
  refs: [
    { ref: { kind: "file", path: "src/a.ts" }, status: "stale", reason: "changed" },
    { ref: { kind: "file", path: "src/b.ts" }, status: "fresh", reason: "unchanged" },
  ],
};

const verdict = freshnessVerdict(
  {
    drift: drift.state,
    lag: { kind: "known", commits: 3, spanMs: 2 * 86_400_000, anchoredAt: 1 },
    refs: drift.refs,
    placement: UNPLACED,
  },
  DEFAULT_FRESHNESS_THRESHOLDS,
);

async function anchorRow(stamps: {
  generated_at_sha: string;
  verified_at_sha?: string;
}): Promise<string | null> {
  render(
    <DriftBanner
      slug="auth"
      drift={drift}
      verdict={verdict}
      basis={null}
      stamps={stamps}
      onRegenerate={() => {}}
      onOpenRef={() => {}}
    />,
  );
  await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));
  const anchorTerm = screen.getAllByRole("term").find((dt) => dt.textContent === "Anchor");
  return anchorTerm?.nextElementSibling?.textContent ?? null;
}

/**
 * The Anchor row names the Freshness anchor — the commit the Lag row beside it
 * counts from — not the generation stamp (ADR-0041, 2026-09-22). On a
 * Revalidated Page the two differ, and naming `generated_at_sha` there showed a
 * commit that no figure in the banner was measured against.
 */
describe("DriftBanner anchor row", () => {
  it("reads as verified at the Revalidation stamp on a Revalidated Page", async () => {
    const row = await anchorRow({ generated_at_sha: "aaaa111", verified_at_sha: "bbbb222" });

    expect(row).toBe("verified at bbbb222");
    expect(row).not.toContain("aaaa111");
  });

  it("reads as generated at the generation stamp when the Page was never revalidated", async () => {
    expect(await anchorRow({ generated_at_sha: "aaaa111" })).toBe("generated at aaaa111");
  });
});

/**
 * The banner's buttons follow the verdict, and never offer a Refresh that has
 * no changed evidence to work from (ADR-0041, amended 2026-09-23).
 */
describe("DriftBanner actions", () => {
  const highLag = {
    kind: "known" as const,
    commits: DEFAULT_FRESHNESS_THRESHOLDS.lag,
    spanMs: 30 * 86_400_000,
    anchoredAt: 1,
  };
  const [staleRef, freshRef] = drift.refs;

  function renderBanner(report: DriftReport, lag: typeof highLag) {
    const onRegenerate = vi.fn();
    const verdict = freshnessVerdict(
      { drift: report.state, lag, refs: report.refs, placement: UNPLACED },
      DEFAULT_FRESHNESS_THRESHOLDS,
    );
    render(
      <DriftBanner
        slug="auth"
        drift={report}
        verdict={verdict}
        basis={null}
        stamps={{ generated_at_sha: "aaaa111" }}
        onRegenerate={onRegenerate}
        onOpenRef={() => {}}
      />,
    );
    return { verdict, onRegenerate };
  }

  it("leads with Regenerate on a Fresh Page past the Lag threshold, and offers no Refresh", async () => {
    const { verdict, onRegenerate } = renderBanner(
      { state: "fresh", refs: [freshRef, freshRef] },
      highLag,
    );

    expect(verdict.recommended).toBe("regenerate");
    expect(screen.getByText(/A Refresh cannot add it/)).toBeVisible();
    // The reason says Refresh cannot help, so no button may offer it.
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Regenerate…" }));
    expect(onRegenerate).toHaveBeenCalledTimes(1);
  });

  it("keeps Refresh beside Regenerate when a citation did change", () => {
    // An Area rolls a changed citation up to Fresh (ADR-0048); Refresh has
    // evidence here, so it stays on offer.
    renderBanner({ state: "fresh", refs: [staleRef, freshRef] }, highLag);

    expect(screen.getByRole("button", { name: "Regenerate…" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
    expect(screen.queryByText(/A Refresh cannot add it/)).toBeNull();
  });

  it("offers Refresh alone when it is what the verdict recommends", () => {
    const { verdict } = renderBanner(
      { state: "stale", refs: [staleRef, freshRef, freshRef] },
      { ...highLag, commits: 1 },
    );

    expect(verdict.recommended).toBe("refresh");
    expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Regenerate…" })).toBeNull();
  });
});

/** The Details grid's value for one term, once the banner is expanded. */
function detailsValue(term: string): string | null {
  const dt = screen.getAllByRole("term").find((node) => node.textContent === term);
  return dt?.nextElementSibling?.textContent ?? null;
}

/**
 * Under a Checkout remedy (ADR-0059) this checkout is older than the Page's
 * evidence, or its history does not reach it. The banner then offers nothing
 * that would stamp the Page, says what the reader must do instead of
 * "nothing", lists the References it did not compare apart from the ones
 * Drift could not decide, and keeps the repair panel back.
 */
describe("DriftBanner under a Checkout remedy", () => {
  const PULL: PagePlacementSummary = {
    trunk: "main",
    newer: ["c0ffee1"],
    shallow: [],
    missing: [],
    incomplete: false,
    codeRootUnverifiable: false,
    wrongRepository: false,
  };
  const SHALLOW: PagePlacementSummary = {
    trunk: "main",
    newer: [],
    shallow: ["c0ffee1"],
    missing: [],
    incomplete: false,
    codeRootUnverifiable: false,
    wrongRepository: false,
  };
  const knownLag = { kind: "known" as const, commits: 2, spanMs: 86_400_000, anchoredAt: 1 };
  const behind = { cause: "checkout-behind" as const, value: "location" as const, commit: "c0ffee1" };
  const behindRef = {
    ref: { kind: "file" as const, path: "src/new.ts" },
    status: "unknown" as const,
    reason: notComparedReason(behind),
    notCompared: behind,
  };
  const undecidedRef = {
    ref: { kind: "symbol" as const, path: "src/big.ts", symbol: "huge" },
    status: "unknown" as const,
    reason: "file too large to parse",
  };
  const goneRef = {
    ref: { kind: "file" as const, path: "src/gone.ts" },
    status: "broken" as const,
    reason: "gone",
  };
  const staleRef = drift.refs[0];

  function renderBanner(report: DriftReport, placement: PagePlacementSummary) {
    const verdict = freshnessVerdict(
      { drift: report.state, lag: knownLag, refs: report.refs, placement },
      DEFAULT_FRESHNESS_THRESHOLDS,
    );
    render(
      <DriftBanner
        slug="auth"
        drift={report}
        verdict={verdict}
        basis="origin/main@c0ffee100000"
        stamps={{ generated_at_sha: "aaaa111" }}
        onRegenerate={() => {}}
        onOpenRef={() => {}}
      />,
    );
    return verdict;
  }

  it("offers no Regenerate, Refresh or Revalidate button under pull, and names the remedy once", () => {
    // Stale on the citations it could compare: with no remedy this Page would
    // be offered a Refresh.
    const verdict = renderBanner(
      { state: "stale", refs: [staleRef, behindRef, undecidedRef] },
      PULL,
    );

    expect(verdict.remedy).toBe("pull");
    expect(verdict.recommended).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Regenerate…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revalidate…" })).toBeNull();
    const instruction = remedyInstruction("pull", "main");
    expect(verdict.reason.endsWith(instruction)).toBe(true);
    expect(document.body.textContent?.split(instruction)).toHaveLength(2);
  });

  it("names the remedy where it used to say nothing was suggested", async () => {
    renderBanner({ state: "stale", refs: [staleRef, behindRef] }, PULL);
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));

    expect(detailsValue("Suggested")).toBe("pull first — no write is offered until then");
  });

  it("lists Checkout-behind References under their own group, apart from Unknown", async () => {
    renderBanner({ state: "stale", refs: [staleRef, behindRef, undecidedRef] }, PULL);
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));

    const newer = screen.getByText("Newer than this checkout").closest("div");
    const unknown = screen.getByText("Unknown").closest("div");
    if (!newer || !unknown) throw new Error("both groups should render");
    expect(within(newer).getByRole("button", { name: "src/new.ts" })).toBeVisible();
    expect(within(newer).getByText(behindRef.reason)).toBeVisible();
    expect(within(newer).queryByRole("button", { name: "src/big.ts # huge" })).toBeNull();
    expect(within(unknown).getByRole("button", { name: "src/big.ts # huge" })).toBeVisible();
    expect(within(unknown).queryByRole("button", { name: "src/new.ts" })).toBeNull();
  });

  it("drops the Unknown group when every unknown Reference is only newer than the checkout", async () => {
    renderBanner({ state: "stale", refs: [staleRef, behindRef] }, PULL);
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));

    expect(screen.getByText("Newer than this checkout")).toBeVisible();
    expect(screen.queryByText("Unknown")).toBeNull();
  });

  it("offers nothing to stamp under fetch full history either", async () => {
    const verdict = renderBanner({ state: "stale", refs: [staleRef] }, SHALLOW);

    expect(verdict.remedy).toBe("fetch-full-history");
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Regenerate…" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));
    expect(detailsValue("Suggested")).toBe(
      "fetch full history first — no write is offered until then",
    );
  });

  it("keeps a Broken Page's investigation, but holds its repair panel back", async () => {
    const verdict = renderBanner({ state: "broken", refs: [goneRef, behindRef] }, PULL);

    expect(verdict.recommended).toBe("investigate");
    await userEvent.setup().click(screen.getByRole("button", { name: /Investigate/ }));
    expect(screen.getByRole("button", { name: "src/gone.ts" })).toBeVisible();
    expect(screen.queryByText("Repair proposals")).toBeNull();
    expect(screen.getByText(/Repair is offered once this checkout can judge the Page/)).toBeVisible();
    expect(detailsValue("Suggested")).toBe(
      "investigate; pull first — no write is offered until then",
    );
  });

  it("never asks for a Revalidation or regeneration in the Lag row while the remedy stands", async () => {
    // An off-line anchor beside a Location commit newer than HEAD: the verdict
    // is the remedy's, and Lag's off-line words end by asking for a stamp.
    const offLine = lagUnknown("off-line", { anchor: "aaaa111", trunk: "main", truncated: false });
    expect(offLine.reason).toMatch(/Revalidate or regenerate/);
    const report: DriftReport = { state: "stale", refs: [staleRef, behindRef] };
    const verdict = freshnessVerdict(
      { drift: report.state, lag: offLine, refs: report.refs, placement: PULL },
      DEFAULT_FRESHNESS_THRESHOLDS,
    );
    render(
      <DriftBanner
        slug="auth"
        drift={report}
        verdict={verdict}
        basis="origin/main@c0ffee100000"
        stamps={{ generated_at_sha: "aaaa111" }}
        onRegenerate={() => {}}
        onOpenRef={() => {}}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));

    expect(verdict.remedy).toBe("pull");
    expect(detailsValue("Lag")).toBe("Anchor aaaa111 is not on main's first-parent history.");
    expect(document.body.textContent).not.toMatch(/revalidat|regenerat/i);
  });

  it("mounts the repair panel for a Broken Page with no remedy, as before", async () => {
    renderBanner({ state: "broken", refs: [goneRef] }, UNPLACED);

    await userEvent.setup().click(screen.getByRole("button", { name: /Investigate/ }));
    expect(screen.getByText("Repair proposals")).toBeVisible();
  });

  it("offers nothing, and holds the repair panel back, in a clone that failed the code.root check", async () => {
    // No remedy, yet every stamp from this clone is refused as a configuration
    // error, and what no longer resolves here may never have been the Page's
    // code (ADR-0059:27).
    const wrong: PagePlacementSummary = { ...UNPLACED, trunk: "main", wrongRepository: true };
    const verdict = renderBanner({ state: "broken", refs: [goneRef, staleRef] }, wrong);

    expect(verdict).toMatchObject({ recommended: null, alternates: [], remedy: null, wrongRepository: true });
    for (const name of ["Refresh", "Regenerate…", "Revalidate…"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByText(/failed the wiki's code\.root check/)).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: /Investigate/ }));
    expect(screen.queryByText("Repair proposals")).toBeNull();
    expect(screen.getByText(/Repair is offered once this checkout can judge the Page/)).toBeVisible();
    expect(detailsValue("Suggested")).toBe("nothing");
  });
});

/**
 * Every Lag figure names the Trunk basis it was counted on (ADR-0059), and a
 * Lag that cannot be counted says why in Lag's own words.
 */
describe("DriftBanner Lag row", () => {
  function renderWithLag(lag: PageLag, basis: string | null) {
    const verdict = freshnessVerdict(
      { drift: drift.state, lag, refs: drift.refs, placement: UNPLACED },
      DEFAULT_FRESHNESS_THRESHOLDS,
    );
    render(
      <DriftBanner
        slug="auth"
        drift={drift}
        verdict={verdict}
        basis={basis}
        stamps={{ generated_at_sha: "aaaa111" }}
        onRegenerate={() => {}}
        onOpenRef={() => {}}
      />,
    );
  }

  it("names the basis a known Lag was counted on", async () => {
    renderWithLag(
      { kind: "known", commits: 3, spanMs: 2 * 86_400_000, anchoredAt: 1 },
      "origin/main@786f4bb00000",
    );
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));

    expect(detailsValue("Lag")).toBe("3 commits over 2 days, counted at origin/main@786f4bb00000");
  });

  it("says why Lag is unknown, which a Stale Page's reason never does", async () => {
    const lag = lagUnknown("no-trunk", { configError: null });
    renderWithLag(lag, null);
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));

    expect(detailsValue("Lag")).toBe(lag.reason);
  });
});
