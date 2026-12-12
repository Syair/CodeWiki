import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceImpactDetail, WorkspaceImpactSummary } from "@/lib/wiki/workspace-impact/schema";
import { DEFAULT_IMPACT_FORM, type ImpactMemberOption } from "@/lib/wiki/workspace-impact/request-form";
import { featureWikiUrl, inProject } from "@/lib/wiki/placement/reader-url";
import { workspaceAskCitationUrl } from "@/lib/wiki/workspace/workspace-url";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";

const router = { replace: vi.fn(), push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/w/w1/impact",
}));

import { MAX_KEPT_ADDRESS, WorkspaceImpactView } from "./workspace-impact-view";

const hex = (c: string) => c.repeat(64);
const A = `im_${hex("a")}`;
const B = `im_${hex("b")}`;
const PA = "01M9QV0000000000000000000A" as ProjectId;
const PB = "01M9QV0000000000000000000B" as ProjectId;
const F1 = "01M9QV00000000000000000F01" as FeatureId;
const F2 = "01M9QV00000000000000000F02" as FeatureId;
const SHA = "1".repeat(40);
/** The token the analysis issued for shop-web's checkout: the one it read, not the one the screen read. */
const ANALYSED = "f".repeat(64);
const id = (prefix: string, c: string) => `${prefix}_${hex(c)}`;

const MEMBERS: ImpactMemberOption[] = [
  { id: A, name: "shop-web", features: [{ featureId: F1, name: "Check out" }], link: { memberId: "askA", projectId: PA, checkout: hex("c") }, note: null },
  {
    id: B, name: "shop-api", features: [{ featureId: F2, name: "Fulfil an order" }], link: null,
    note: "Its Project id does not open this checkout here, so its targets are named without links.",
  },
];

const target = (memberId: string, projectId: ProjectId, extra: Record<string, unknown>) => ({ memberId, projectId, ...extra }) as never;
const pointer = (c: string, kind: string, to: unknown, from?: unknown) =>
  ({ id: id("ie", c), kind, to, ...(from ? { from } : {}), freshness: "observed", review: "derived" }) as never;

function summary(over: Partial<WorkspaceImpactSummary> = {}): WorkspaceImpactSummary {
  return {
    version: 1,
    workspaceId: "w1",
    analysisId: id("ia", "9"),
    context: { version: 1, workspaceId: "w1", memberId: A, analysisId: id("ia", "9") },
    input: { kind: "commits", base: SHA, head: "2".repeat(40) },
    members: [
      { id: A, projectId: PA, name: "shop-web", checkout: "resolved", revision: { commit: SHA, dirty: false, dirtyStatusHash: null, scannedContentHash: null }, mapRevision: hex("d"), checkoutToken: ANALYSED },
      { id: B, projectId: PB, name: "shop-api", checkout: "resolved", revision: { commit: SHA, dirty: true, dirtyStatusHash: null, scannedContentHash: null }, mapRevision: null },
    ],
    items: [
      {
        id: id("ii", "1"), target: target(A, PA, { kind: "feature", featureId: F1 }), reach: "direct", reason: "feature-reference",
        paths: [[id("ie", "1"), id("ie", "2")]], omittedPaths: 0,
        suggestedReads: [{ memberId: A, path: "src/checkout.ts", basis: "head", commit: SHA }], suggestedTests: [],
      },
      {
        id: id("ii", "2"), target: target(B, PB, { kind: "feature", featureId: F2 }), reach: "expanded", reason: "http-observation",
        paths: [[id("ie", "1"), id("ie", "3")]], omittedPaths: 2,
        suggestedReads: [], suggestedTests: [{ memberId: B, path: "test/orders.test.ts", basis: "current", commit: SHA }],
      },
    ],
    evidence: [
      pointer("1", "file-change", target(A, PA, { kind: "file", path: "src/checkout.ts" })),
      pointer("2", "feature-reference", target(A, PA, { kind: "feature", featureId: F1 })),
      pointer("3", "http-observation", target(B, PB, { kind: "feature", featureId: F2 }), target(A, PA, { kind: "file", path: "src/checkout.ts" })),
    ],
    coverage: [{ stage: "http", status: "searched", code: "routes-read" }],
    limits: {
      depth: 3, nodes: 128, edges: 256, paths: 256, changes: 64, scanFiles: 768, scanEntries: 12000,
      scanBytes: 12582912, timeMs: 15000, items: 30, summaryBytes: 49152, detailItems: 30, detailBytes: 24576,
    },
    omittedItems: 0,
    ...over,
  };
}

const DETAIL: WorkspaceImpactDetail = {
  version: 1, workspaceId: "w1", analysisId: id("ia", "9"),
  evidence: [
    {
      id: id("ie", "1"), kind: "file-change", to: target(A, PA, { kind: "file", path: "src/checkout.ts" }), freshness: "observed",
      review: "derived", locations: [{ memberId: A, path: "src/checkout.ts", basis: "head", commit: SHA }], tests: [],
      change: { path: "src/checkout.ts", status: "deleted" },
    },
    {
      id: id("ie", "3"), kind: "http-observation", from: target(A, PA, { kind: "file", path: "src/checkout.ts" }),
      to: target(B, PB, { kind: "feature", featureId: F2 }), freshness: "observed", review: "derived",
      locations: [{ memberId: B, path: "app/api/orders/route.ts", basis: "current", commit: SHA, lines: [3, 9] }], tests: [],
      http: { method: "POST", routeMatch: "exact", serviceResolution: "corroborated" },
    },
  ],
  coverage: [], paths: [{ itemId: id("ii", "2"), evidenceIds: [id("ie", "1"), id("ie", "3")] }], omittedEvidence: 0, omittedPaths: 1,
};

/** A fetch whose answers the test releases one by one; each request's URL, body and signal kept. */
function heldFetch() {
  const calls: { url: string; body: Record<string, unknown>; signal: AbortSignal; release: (body: unknown, status?: number) => void }[] = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    new Promise<Response>((resolve) => {
      calls.push({
        url,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
        signal: init.signal!,
        release: (body, status = 200) => resolve(Response.json(body, { status })),
      });
    }));
  return calls;
}

function view(initial = { ...DEFAULT_IMPACT_FORM, member: A }) {
  return <WorkspaceImpactView workspace={{ id: "w1", name: "Shop" }} members={MEMBERS} initial={initial} />;
}

const analyse = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "Analyse impact" }));

beforeEach(() => {
  router.replace.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("WorkspaceImpactView", () => {
  it("never substitutes the first member for a removed map selection, even with the same Feature id", async () => {
    const calls = heldFetch();
    const user = userEvent.setup();
    render(view({ ...DEFAULT_IMPACT_FORM, member: id("im", "e"), mode: "seeds", seeds: [{ kind: "feature", featureId: F1 }] }));
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("");
    expect(screen.getByRole("alert")).toHaveTextContent(/no longer/);
    await analyse(user);
    expect(calls).toHaveLength(0);
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), A);
    expect(screen.getByRole("combobox", { name: "Feature" })).toHaveValue("");
  });

  it("asks the shared V1 summary route and keeps the inputs, not the result, in the URL", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await user.clear(screen.getByRole("textbox", { name: "Base commit, branch or tag" }));
    await user.type(screen.getByRole("textbox", { name: "Base commit, branch or tag" }), "main");
    await analyse(user);
    expect(calls[0]!.url).toBe("/api/workspaces/impact");
    // The screen asks for the checkout tokens it links with; a caller that does not gets the V1 response.
    expect(calls[0]!.body).toEqual({
      version: 1, workspaceId: "w1", member: A, input: { kind: "commits", base: "main", head: "HEAD" }, include: ["checkoutTokens"],
    });
    expect(router.replace).toHaveBeenCalledWith(`/w/w1/impact?member=${A}&mode=commits&base=main&head=HEAD`, { scroll: false });
  });

  it("refuses inputs the shared schema refuses, before sending anything", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await user.clear(screen.getByRole("textbox", { name: "Base commit, branch or tag" }));
    await user.type(screen.getByRole("textbox", { name: "Base commit, branch or tag" }), "--output=/tmp/x");
    await analyse(user);
    expect(screen.getByRole("alert").textContent).toContain("Enter a local commit, branch or tag");
    expect(calls).toHaveLength(0);
  });

  it("groups direct changes apart from downstream candidates by member, with reasons, paths, tests and exact-checkout links", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await analyse(user);
    await act(async () => calls[0]!.release(summary()));
    const direct = screen.getByRole("region", { name: "Direct changes in shop-web" });
    const downstream = screen.getByRole("region", { name: "Downstream in shop-api" });
    // The reason, then the evidence path that leads there.
    expect(within(direct).getAllByText("A Feature cites it").length).toBeGreaterThan(0);
    expect(within(direct).getByText("File changed")).toBeInTheDocument();
    expect(within(downstream).getAllByText("HTTP call").length).toBeGreaterThan(0);
    // shop-web's Feature opens through the Workspace's exact-checkout step; shop-api's id opens another checkout here.
    expect(within(direct).getByRole("link", { name: /Feature “Check out”/ })).toHaveAttribute(
      "href",
      workspaceAskCitationUrl(
        "w1",
        { memberId: "askA", projectId: PA, url: inProject(PA, featureWikiUrl({ featureId: F1, name: "Check out" })), checkout: ANALYSED },
        "impact",
      ),
    );
    expect(within(downstream).queryByRole("link")).toBeNull();
    expect(downstream.textContent).toContain("Feature “Fulfil an order”");
    expect(downstream.textContent).toContain("1 evidence path, 2 more left out by the summary limit");
    // A related test only where the evidence observed one.
    expect(downstream.querySelector("[data-impact-tests]")!.textContent).toContain("test/orders.test.ts");
    expect(direct.querySelector("[data-impact-tests]")).toBeNull();
    expect(document.querySelector("[data-impact-verdict]")!.textContent).toBe("2 potential impacts: 1 direct, 1 downstream.");
    expect(document.querySelector("[data-impact-members]")!.textContent).toContain("shop-api: read, commit 111111111111, with uncommitted changes, no Feature map read");
  });

  it.each([
    ["partial", { items: [], coverage: [{ stage: "references", status: "truncated", code: "scan-files", count: 4 }] }, "not a finding that the change is safe"],
    ["no context", { items: [], context: null }, "not a finding that the change is safe"],
    ["complete", { items: [], coverage: [{ stage: "references", status: "searched-without-matches", code: "none" }] }, "not proof the change is safe"],
  ] as const)("never reads an empty %s result as safe to change", async (_name, over, said) => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await analyse(user);
    await act(async () => calls[0]!.release(summary(over as unknown as Partial<WorkspaceImpactSummary>)));
    const verdict = document.querySelector("[data-impact-verdict]")!;
    expect(verdict.textContent).toContain(said);
    expect(verdict.textContent).not.toMatch(/safe to change/i);
  });

  it("names missing members and truncation apart from what was searched", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await analyse(user);
    const base = summary();
    await act(async () =>
      calls[0]!.release(
        summary({
          members: [base.members[0]!, { ...base.members[1]!, checkout: "unavailable" }],
          coverage: [{ stage: "scope", status: "unavailable", code: "member-checkout-missing", memberId: B }, { stage: "summary", status: "truncated", code: "items", count: 3 }],
          omittedItems: 3,
        }),
      ),
    );
    expect(document.querySelector("[data-impact-missing]")!.textContent).toBe("Not read: shop-api (checkout unavailable).");
    expect(document.querySelector("[data-impact-verdict]")!.getAttribute("data-impact-verdict")).toBe("partial");
    const coverage = document.querySelector("[data-impact-coverage]")!.textContent!;
    expect(coverage).toContain("Unavailablescope: member-checkout-missing — shop-api");
    expect(coverage).toContain("Truncated by a limitsummary: items (3)");
    expect(screen.getByText("3 more candidates left out by the summary limit.")).toBeInTheDocument();
  });

  it("expands one item's evidence through the detail route, renders what it returned, and returns focus on close", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await analyse(user);
    await act(async () => calls[0]!.release(summary()));
    const downstream = screen.getByRole("region", { name: "Downstream in shop-api" });
    const toggle = within(downstream).getByRole("button", { name: "Show evidence" });
    await user.click(toggle);
    expect(calls[1]!.url).toBe("/api/workspaces/impact/detail");
    expect(calls[1]!.body).toEqual({ version: 1, workspaceId: "w1", context: summary().context, ids: [id("ii", "2")] });
    await act(async () => calls[1]!.release(DETAIL));
    const detail = within(downstream).getByRole("region", { name: "Evidence detail" });
    expect(within(detail).getByRole("heading", { name: "Evidence detail" })).toHaveFocus();
    expect(detail.textContent).toContain("deleted: src/checkout.ts");
    expect(detail.textContent).toContain("POST call; route match exact; service corroborated");
    expect(detail.textContent).toContain("app/api/orders/route.ts : 3–9");
    expect(detail.textContent).toContain("Left out by the detail limit: 0 evidence records, 1 path.");
    await user.click(within(detail).getByRole("button", { name: "Close evidence detail" }));
    await waitFor(() => expect(toggle).toHaveFocus());
    expect(within(downstream).queryByRole("region", { name: "Evidence detail" })).toBeNull();
  });

  it("marks the whole analysis stale when detail is refused as stale, and reruns it only when asked", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await analyse(user);
    await act(async () => calls[0]!.release(summary()));
    await user.click(within(screen.getByRole("region", { name: "Direct changes in shop-web" })).getByRole("button", { name: "Show evidence" }));
    await act(async () => calls[1]!.release({ error: "The analysis context is stale; run a new summary." }, 409));
    expect(document.querySelector("[data-impact-stale]")).not.toBeNull();
    // Nothing of a second read is mixed in: no detail is shown, and none can be opened.
    expect(screen.queryByRole("region", { name: "Evidence detail" })).toBeNull();
    for (const button of screen.getAllByRole("button", { name: "Show evidence" })) expect(button).toBeDisabled();
    expect(calls).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Run the analysis again" }));
    expect(calls[2]!.url).toBe("/api/workspaces/impact");
    expect(calls[2]!.body).toEqual(calls[0]!.body);
  });

  it("drops a late answer to a superseded run, and Cancel or leaving stops the live request", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    const { unmount } = render(view());
    await analyse(user);
    // Another input, analysed while the first is still running.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(screen.getByText("Cancelled. No result was kept.")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /Before a change/ }));
    await user.type(screen.getByRole("textbox", { name: "Path in the project" }), "src/checkout.ts");
    await analyse(user);
    await act(async () => calls[0]!.release(summary({ items: [] })));
    expect(document.querySelector("[data-impact-verdict]")).toBeNull();
    await act(async () => calls[1]!.release(summary()));
    expect(document.querySelector("[data-impact-verdict]")!.textContent).toContain("2 potential impacts");
    expect(calls[1]!.body.input).toEqual({ kind: "seeds", seeds: [{ kind: "file", path: "src/checkout.ts" }] });

    // A changed input marks the shown result as the earlier inputs'.
    await user.type(screen.getByRole("textbox", { name: "Path in the project" }), "x");
    expect(document.querySelector("[data-impact-inputs-changed]")).not.toBeNull();
    await analyse(user);
    expect(calls[2]!.signal.aborted).toBe(false);
    unmount();
    expect(calls[2]!.signal.aborted).toBe(true);
  });

  it("offers the same analysis as a CLI command for POSIX shells and PowerShell", async () => {
    const user = userEvent.setup();
    heldFetch();
    render(view());
    const cli = document.querySelector("[data-impact-cli]")!;
    await user.click(within(cli as HTMLElement).getByText("The same analysis from a terminal"));
    expect(cli.querySelector("[data-impact-cli-text]")!.textContent).toBe(
      `WORKSPACE_DIR='<workspace-save-location>'\ncodewiki workspace-impact summary --workspace "$WORKSPACE_DIR" --member '${A}' commits 'HEAD~1' 'HEAD'`,
    );
    await user.click(within(cli as HTMLElement).getByRole("radio", { name: "PowerShell" }));
    expect(cli.querySelector("[data-impact-cli-text]")!.textContent).toContain("--workspace $WorkspaceDir");
  });

  it("binds each link to the checkout token the analysis issued, never one the screen read (COD-309 re-review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    const { rerender } = render(view());
    await analyse(user);
    // The screen read wiki A (token c); a replacement, B, finished first, and the analysis read B.
    await act(async () => calls[0]!.release(summary()));
    const link = () => within(screen.getByRole("region", { name: "Direct changes in shop-web" })).getByRole("link", { name: /Feature “Check out”/ });
    const token = () => new URL(link().getAttribute("href")!, "http://localhost").searchParams.get("c");
    expect(token()).toBe(ANALYSED);
    expect(token()).not.toBe(hex("c"));
    // Reading the roster again changes nothing of a result already shown.
    const replaced = [{ ...MEMBERS[0]!, link: { ...MEMBERS[0]!.link!, checkout: hex("e") } }, MEMBERS[1]!];
    rerender(<WorkspaceImpactView workspace={{ id: "w1", name: "Shop" }} members={replaced} initial={{ ...DEFAULT_IMPACT_FORM, member: A }} />);
    expect(token()).toBe(ANALYSED);
  });

  it("withholds a link when the analysis issued no checkout token (COD-309 re-review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await analyse(user);
    const base = summary();
    const { checkoutToken: _issued, ...untokened } = base.members[0]!;
    expect(_issued).toBe(ANALYSED);
    await act(async () => calls[0]!.release(summary({ members: [untokened, base.members[1]!] })));
    const direct = screen.getByRole("region", { name: "Direct changes in shop-web" });
    expect(within(direct).queryByRole("link")).toBeNull();
    expect(direct.textContent).toContain("Feature “Check out”");
  });

  it("withholds a link whose checkout the summary itself could not resolve (COD-309 review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view());
    await analyse(user);
    const base = summary();
    await act(async () => calls[0]!.release(summary({ members: [{ ...base.members[0]!, checkout: "ambiguous" }, base.members[1]!] })));
    const direct = screen.getByRole("region", { name: "Direct changes in shop-web" });
    expect(within(direct).queryByRole("link")).toBeNull();
    expect(direct.textContent).toContain("Feature “Check out”");
  });

  it("clears a Feature chosen in another project, and refuses to send one that is not the selected project's (COD-309 review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(view({ ...DEFAULT_IMPACT_FORM, member: A, mode: "seeds", seeds: [{ kind: "feature", featureId: F1 }] }));
    const feature = () => screen.getByRole("combobox", { name: "Feature" }) as HTMLSelectElement;
    expect(feature().value).toBe(F1);
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), B);
    // shop-api's list shows no choice, and nothing of shop-web's is kept.
    expect(feature().value).toBe("");
    await analyse(user);
    expect(screen.getByRole("alert").textContent).toContain("Seed 1 Feature: choose a Feature of the selected project.");
    expect(calls).toHaveLength(0);
    await user.selectOptions(feature(), F2);
    await analyse(user);
    expect(calls[0]!.body).toMatchObject({ member: B, input: { kind: "seeds", seeds: [{ kind: "feature", featureId: F2 }] } });
  });

  it("keeps eighty seeds out of the address, which never grows past its limit, and still sends them (COD-309 re-review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    const seeds = Array.from({ length: 80 }, (_, i) => ({ kind: "file" as const, path: `src/module-${i}/a-rather-long-file-name-${i}.ts` }));
    render(view({ ...DEFAULT_IMPACT_FORM, member: A, mode: "seeds", seeds }));
    await analyse(user);
    expect(calls[0]!.body.input).toEqual({ kind: "seeds", seeds });
    // No navigation at all over the limit; the screen says the address will not bring them back.
    expect(router.replace).not.toHaveBeenCalled();
    expect(document.querySelector("[data-impact-unkept]")!.textContent).toContain("too long to keep in the address");
    await act(async () => calls[0]!.release(summary()));
    // A short input set is kept again, and its address is within the limit.
    await user.click(screen.getByRole("radio", { name: "Two commits" }));
    await analyse(user);
    const [address] = router.replace.mock.calls.at(-1)!;
    expect(String(address).length).toBeLessThanOrEqual(MAX_KEPT_ADDRESS);
    expect(document.querySelector("[data-impact-unkept]")).toBeNull();
  });
});
