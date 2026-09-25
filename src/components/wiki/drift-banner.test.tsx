import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DriftReport } from "@/lib/drift";
import { freshnessVerdict } from "@/lib/wiki/freshness-verdict";
import { UNPLACED } from "@/lib/wiki/placement-summary";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/policy";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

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
