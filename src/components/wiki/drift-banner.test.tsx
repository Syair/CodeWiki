import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DriftReport } from "@/lib/drift";
import { freshnessVerdict } from "@/lib/wiki/freshness-verdict";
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
