import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DiscoveryRow, EvidenceReview } from "@/lib/wiki/relationship-discovery/proposal";
import type { DiscoverySnapshot } from "@/lib/wiki/relationship-discovery/run";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import { WorkspaceRelationshipDiscovery } from "./workspace-relationship-discovery";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/workspace/map", useRouter: () => ({ refresh }) }));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice, detectedAgent } = await import("@/test/agent-choice");
  return {
    useAgents: () =>
      stubAgentChoice({
        agents: [detectedAgent({ id: "deepseek", name: "DeepSeek", transport: "api" })],
        selection: { agentId: "deepseek", model: "deepseek-v4-flash" },
      }),
  };
});

const NOW = "2026-12-10T00:00:00.000Z";
const REVISION = `sha256:${"a".repeat(32)}`;
const WEB = "01M9RV000000000000000000WB";
const API = "01M9RV000000000000000000AP";
const STATE: WorkspaceMapState = { status: "ok", externals: [], connections: [], handOvers: [], revision: REVISION };

const id = (n: number) => `c_${String(n).padStart(64, "0")}`;

function pair(over: Partial<EvidenceReview> = {}): EvidenceReview {
  return {
    id: `e_${"1".repeat(64)}`,
    method: "POST",
    requestPath: "/api/orders",
    routePath: "/api/orders",
    caller: { path: "src/checkout.ts", line: 12, attribution: "symbol", symbol: "placeOrder" },
    route: { path: "app/api/orders/route.ts", line: 3, attribution: "symbol", symbol: "POST" },
    preferred: true,
    routeMatch: "exact",
    ownership: "inferred",
    ownershipReason: "A relative request matches routes in just this member.",
    alternativeRoutes: 0,
    competingRoutes: [],
    routingComplete: true,
    previews: { caller: 'await fetch("/api/orders", { method: "POST" })', route: "export async function POST() {}", callerTruncated: false, routeTruncated: true },
    ...over,
  };
}

function row(n: number, over: Partial<DiscoveryRow> = {}): DiscoveryRow {
  const end = (projectId: string, memberName: string, featureName: string) => ({
    projectId: projectId as DiscoveryRow["from"]["projectId"],
    featureId: `01M9RV00000000000000000F${n}${memberName.length}` as DiscoveryRow["from"]["featureId"],
    memberName,
    featureName,
    goal: "",
    boundary: "",
  });
  const evidence = over.evidence ?? [pair()];
  return {
    candidateId: id(n),
    verb: "calls",
    from: end(WEB, "shop-web", `Feature ${n}`),
    to: end(API, "shop-api", "Fulfil an order"),
    evidence,
    omittedSamples: 0,
    decision: "connection",
    evidenceIds: evidence.map((each) => each.id),
    justification: "The checkout posts the order to the API route.",
    committable: true,
    ownershipConfirmed: false,
    reason: "Member not confirmed. Approving asserts that the request reaches this member.",
    ...over,
  };
}

function diagnostics(over: Partial<DiscoverySnapshot["diagnostics"]> = {}): DiscoverySnapshot["diagnostics"] {
  return {
    discovered: 3, lowerBound: false, duplicateApproved: 0, duplicateUnverified: 0, evaluated: 3, validated: 3, unjudged: 0,
    deferredByTokens: 0, deferredByRows: 0, deferredByCalls: 0, remainingUnattempted: 0, samplesOmitted: 0, unresolvedOwnership: 0,
    unresolvedRequests: 0, unmatchedRequests: 0, pairsDeferred: 0, routeComparisons: 4, incompleteRouteShapes: 0,
    incompleteRouteRequests: 0, gaps: [], gapsOmitted: 0, budgetStop: null, mode: "native",
    ...over,
  };
}

function snapshot(over: Partial<DiscoverySnapshot> = {}, rows: DiscoveryRow[] | null = [row(1)]): DiscoverySnapshot {
  return {
    id: "relationship-discovery-1",
    workspaceId: "ws",
    phase: "complete",
    agent: { id: "deepseek", model: "deepseek-v4-flash", effort: null },
    startedAt: NOW, updatedAt: NOW, lastActivityAt: NOW, heartbeatAt: NOW,
    step: "finished",
    usage: { calls: 1, promptTokens: 10, outputTokens: 5, requests: 1, estimatedInputTokens: 10, peakInputTokens: 10, providerInputTokens: 10, providerOutputTokens: 5 },
    diagnostics: diagnostics(),
    proposal: rows && { rows, workspaceRevision: REVISION, pendingCount: 0 },
    ...over,
  } as DiscoverySnapshot;
}

type Call = { url: string; method: string; body: unknown };

/** Answer each request by method and path; every request is recorded. */
function stub(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      return answer(call);
    }),
  );
  return calls;
}

const pending = (held: DiscoverySnapshot) => stub(({ method }) => (method === "GET" ? Response.json({ run: held }) : Response.json({})));

afterEach(() => {
  vi.unstubAllGlobals();
  refresh.mockReset();
});

describe("WorkspaceRelationshipDiscovery", () => {
  it("always starts locally, shows progress, and cancels the run it started", async () => {
    const running = snapshot({ phase: "running", step: "scanning", proposal: null });
    const calls = stub(({ method }) => {
      if (method === "POST") return Response.json(running, { status: 202 });
      if (method === "DELETE") return Response.json({ run: { ...running, phase: "cancelled" } });
      return Response.json({ run: null });
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);

    await user.click(screen.getByRole("button", { name: "Discover cross-project calls" }));
    expect(await screen.findByText(/Scanning the members' code/)).toBeInTheDocument();
    const started = calls.find((call) => call.method === "POST")!;
    expect(started.url).toBe("/api/workspaces/relationship-discovery?id=ws");
    expect(started.body).toEqual({ mode: "local" });

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discovery was cancelled. Nothing was written.")).toBeInTheDocument();
    expect(calls.find((call) => call.method === "DELETE")!.url).toBe(
      "/api/workspaces/relationship-discovery?id=ws&runId=relationship-discovery-1",
    );
    expect(screen.getByRole("button", { name: "Discover cross-project calls" })).toBeEnabled();
  });

  it("only requests an evaluation after a click, and names the current proposal on each retry", async () => {
    const item = row(1, { committable: false, decision: "undetermined", reason: "Local scan only." });
    const scan = snapshot({
      diagnostics: diagnostics({ mode: "local", evaluated: 0, unjudged: 1, validated: 0 }),
      proposal: { rows: [item], workspaceRevision: REVISION, pendingCount: 1 },
    });
    const failed = snapshot({
      id: "failed", diagnostics: diagnostics({ evaluated: 1, unjudged: 1, validated: 0 }),
      proposal: { rows: [{ ...item, reason: "The Agent omitted a decision." }], workspaceRevision: REVISION, pendingCount: 1 },
    });
    const calls = stub(({ method }) => method === "GET" ? Response.json({ run: scan }) : Response.json(failed));
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    const evaluate = await screen.findByRole("button", { name: "Evaluate 1 candidate" });
    expect(screen.getByRole("button", { name: "Approve selected (0)" })).toBeDisabled();
    expect(calls.filter(call => call.method === "POST")).toHaveLength(0);
    await user.click(evaluate);
    await user.click(await screen.findByRole("button", { name: "Retry 1 pending candidate" }));
    expect(calls.filter(call => call.method === "POST").map(call => call.body)).toEqual(
      [scan.id, failed.id].map(runId => ({ mode: "evaluate", runId, agentId: "deepseek", model: "deepseek-v4-flash" })),
    );
  });

  it("reattaches to a proposal that waits for review", async () => {
    pending(snapshot());
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    expect(await screen.findByRole("list", { name: "Discovered candidates" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Discover cross-project calls" })).not.toBeInTheDocument();
  });

  it("names an unusable Workspace map as a gap, and a refused start in the same way", async () => {
    stub(({ method }) =>
      method === "POST"
        ? Response.json({ error: "A Relationship Discovery Run is active or a proposal awaits review." }, { status: 409 })
        : Response.json({ run: null }),
    );
    const { rerender } = render(
      <WorkspaceRelationshipDiscovery workspaceId="ws" state={{ status: "unavailable", path: "/x", message: "workspace-map.json is corrupt." }} />,
    );
    expect(screen.getByText("Discovery cannot run on this Workspace")).toBeInTheDocument();
    expect(screen.getByText("workspace-map.json is corrupt.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discover cross-project calls" })).toBeDisabled();

    rerender(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Discover cross-project calls" }));
    const gap = await screen.findByRole("alert");
    expect(gap).toHaveTextContent("Discovery could not continue");
    expect(gap).toHaveTextContent("A Relationship Discovery Run is active or a proposal awaits review.");
  });

  it("gives committable rows a checkbox, and disables every other row with its reason", async () => {
    const rows = [
      row(1, { ownershipConfirmed: true, reason: null, evidence: [pair({ ownership: "corroborated" })] }),
      row(2),
      row(3, { decision: "hand-over", committable: false, reason: "HTTP evidence does not establish a user Hand-over." }),
      row(4, {
        committable: false,
        evidence: [pair({ caller: { path: "src/a.ts", line: 1, attribution: "file-only" } })],
        reason: "File-only attribution does not establish the Feature at both ends.",
      }),
      row(5, { committable: false, evidence: [pair({ routeMatch: "ambiguous" })], reason: "The preferred HTTP route is ambiguous." }),
      row(6, { committable: false, evidence: [pair({ ownership: "unresolved" })], reason: "Destination ownership is unresolved." }),
      row(7, { decision: "undetermined", justification: null, committable: false, reason: "The Agent omitted a decision for this candidate." }),
    ];
    pending(snapshot({}, rows));
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    const list = await screen.findByRole("list", { name: "Discovered candidates" });
    const items = within(list).getAllByRole("listitem").filter((item) => item.hasAttribute("data-discovery-row"));

    expect(within(list).getAllByRole("checkbox")).toHaveLength(2);
    expect(within(items[0]!).getByRole("checkbox", { name: "Feature 1 in shop-web calls Fulfil an order in shop-api" })).not.toBeChecked();
    for (const [index, reason] of [
      [2, "HTTP evidence does not establish a user Hand-over."],
      [3, "File-only attribution does not establish the Feature at both ends."],
      [4, "The preferred HTTP route is ambiguous."],
      [5, "Destination ownership is unresolved."],
      [6, "The Agent omitted a decision for this candidate."],
    ] as const) {
      expect(items[index]).toHaveAttribute("data-committable", "false");
      expect(within(items[index]!).queryByRole("checkbox")).not.toBeInTheDocument();
      expect(within(items[index]!).getByText(reason)).toBeInTheDocument();
    }
    // Every row names its endpoints, the verb and its candidate id.
    expect(items[2]).toHaveTextContent(`shop-web → calls → shop-api · candidate ${id(3)}`);
    expect(within(items[3]!).getByText(/file only: the Feature is not established/)).toBeInTheDocument();
    expect(within(items[4]!).getByText(/Ambiguous route match/)).toBeInTheDocument();
    expect(within(items[5]!).getByText("Member unresolved")).toBeInTheDocument();
  });

  it("labels an inferred member as not confirmed, saying what approving states", async () => {
    pending(snapshot({}, [row(1, { ownershipConfirmed: true, reason: null }), row(2)]));
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    const list = await screen.findByRole("list", { name: "Discovered candidates" });
    const unconfirmed = list.querySelectorAll("[data-member-unconfirmed]");
    expect(unconfirmed).toHaveLength(1);
    expect(unconfirmed[0]).toHaveTextContent("Member not confirmed. No evidence confirms which member serves this request; approving states that it reaches shop-api.");
    expect(within(list).getByRole("checkbox", { name: "Feature 2 in shop-web calls Fulfil an order in shop-api" })).toHaveAccessibleDescription(
      /Member not confirmed/,
    );
  });

  it("approves only the selected rows, after one confirmation, against the revision the review was shown at", async () => {
    const calls = stub(({ method, url }) => {
      if (url.includes("/decision")) return Response.json({ approved: true, revision: `sha256:${"b".repeat(32)}`, connectionIds: ["01M9RV000000000000000000C1"] });
      return method === "GET" ? Response.json({ run: snapshot({}, [row(1), row(2), row(3)]) }) : Response.json({});
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    const approve = await screen.findByRole("button", { name: "Approve selected (0)" });
    expect(approve).toBeDisabled();

    await user.click(screen.getByRole("checkbox", { name: /^Feature 2 / }));
    await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
    const dialog = screen.getByRole("alertdialog", { name: "Approve 1 Connection?" });
    expect(dialog).toHaveTextContent("Feature 2 in shop-web calls Fulfil an order in shop-api.");
    expect(dialog).toHaveTextContent("Member not confirmed: approving states that this request reaches shop-api.");
    const confirm = within(dialog).getByRole("button", { name: "Approve 1 Connection" });
    expect(confirm).toHaveFocus();
    // Escape backs out, with nothing sent.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve selected (1)" })).toHaveFocus();
    expect(calls.some((call) => call.url.includes("/decision"))).toBe(false);

    await user.keyboard("{Enter}");
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Approve 1 Connection" }));
    expect(await screen.findByText("1 Connection added to the Workspace map.")).toBeInTheDocument();
    const decisions = calls.filter((call) => call.url.includes("/decision"));
    expect(decisions).toEqual([
      {
        url: "/api/workspaces/relationship-discovery/decision?id=ws",
        method: "POST",
        body: { action: "approve", runId: "relationship-discovery-1", seenWorkspaceRevision: REVISION, candidateIds: [id(2)] },
      },
    ]);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("list", { name: "Discovered candidates" })).not.toBeInTheDocument();
  });

  it("shows a stale refusal, keeps the review, and offers re-run and discard", async () => {
    const stale = "The reviewed Workspace map revision changed since review. Discard this proposal and run discovery again.";
    const calls = stub(({ method, url, body }) => {
      if (url.includes("/decision")) {
        return (body as { action: string }).action === "approve"
          ? Response.json({ error: stale }, { status: 409 })
          : Response.json({ discarded: true });
      }
      return method === "GET" ? Response.json({ run: snapshot() }) : Response.json({});
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    await user.click(await screen.findByRole("checkbox", { name: /^Feature 1 / }));
    await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
    await user.click(screen.getByRole("button", { name: "Approve 1 Connection" }));

    const refusal = await screen.findByRole("alert");
    expect(refusal).toHaveTextContent(stale);
    expect(refusal).toHaveTextContent("The Workspace map was not changed.");
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("list", { name: "Discovered candidates" })).toBeInTheDocument();
    expect(within(refusal).getByRole("button", { name: "Run discovery again" })).toBeEnabled();

    await user.click(within(refusal).getByRole("button", { name: "Discard proposal" }));
    expect(await screen.findByText("The proposal was discarded. Nothing was written.")).toBeInTheDocument();
    expect(calls.filter((call) => call.url.includes("/decision")).map((call) => call.body)).toEqual([
      { action: "approve", runId: "relationship-discovery-1", seenWorkspaceRevision: REVISION, candidateIds: [id(1)] },
      { action: "discard", runId: "relationship-discovery-1" },
    ]);
  });

  // Review finding 1: the server completes an approval whose client went away, and answers a replay with 404.
  it("calls an approval with a lost answer unconfirmed, and reads the map and the run again before anything else", async () => {
    let reads = 0;
    let committed = false;
    stub(({ method, url }) => {
      if (url.includes("/decision")) {
        committed = true;
        throw new TypeError("Failed to fetch");
      }
      if (method === "GET") reads += 1;
      return Response.json({ run: committed ? null : snapshot() });
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    await user.click(await screen.findByRole("checkbox", { name: /^Feature 1 / }));
    await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
    await user.click(screen.getByRole("button", { name: "Approve 1 Connection" }));

    const outcome = await screen.findByText(/No answer came back for the approval, so whether it took effect is not confirmed\./);
    expect(outcome).toHaveTextContent("check the map's Connections before deciding again.");
    expect(outcome).not.toHaveTextContent("was not changed");
    expect(refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reads).toBe(2));
    // The approval landed, so no proposal is offered for a second decision.
    expect(screen.queryByRole("list", { name: "Discovered candidates" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Discover cross-project calls" })).toBeEnabled());
  });

  // Verification of PR #207: the read that should settle a lost answer can fail as well.
  it("says it could not confirm the outcome when reading the run again fails, and confirms it on a retry", async () => {
    let committed = false;
    let offline = false;
    const reads: string[] = [];
    stub(({ method, url }) => {
      if (url.includes("/decision")) {
        // The server commits; the answer and the connection are lost.
        committed = true;
        offline = true;
        throw new TypeError("Failed to fetch");
      }
      if (method === "GET") {
        reads.push(offline ? "failed" : "ok");
        if (offline) throw new TypeError("Failed to fetch");
      }
      return Response.json({ run: committed ? null : snapshot() });
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    await user.click(await screen.findByRole("checkbox", { name: /^Feature 1 / }));
    await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
    await user.click(screen.getByRole("button", { name: "Approve 1 Connection" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not confirm the outcome");
    expect(alert).toHaveTextContent("Reading the run again failed: Failed to fetch");
    expect(alert).toHaveTextContent("Whether the Workspace map on this page is current is not known");
    expect(screen.queryByText(/read again/)).not.toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
    // The old proposal is not offered for a decision, and no new run can start, until the outcome is known.
    expect(screen.queryByRole("list", { name: "Discovered candidates" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discover cross-project calls" })).toBeDisabled();

    offline = false;
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/The run was read again and the Workspace map refreshed: check the map's Connections/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reads).toEqual(["ok", "failed", "ok"]);
    // The approval landed, so there is nothing left to decide.
    expect(screen.queryByRole("list", { name: "Discovered candidates" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discover cross-project calls" })).toBeEnabled();
  });

  it("brings a proposal back for review when its approval's answer was lost before it landed", async () => {
    stub(({ method, url }) => {
      if (url.includes("/decision")) throw new TypeError("Failed to fetch");
      return method === "GET" ? Response.json({ run: snapshot() }) : Response.json({});
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    await user.click(await screen.findByRole("checkbox", { name: /^Feature 1 / }));
    await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
    await user.click(screen.getByRole("button", { name: "Approve 1 Connection" }));
    await screen.findByText(/whether it took effect is not confirmed/);
    // Read again, the proposal still waits, with a fresh selection.
    expect(await screen.findByRole("checkbox", { name: /^Feature 1 / })).not.toBeChecked();
    expect(screen.getByText(/whether it took effect is not confirmed/)).toBeInTheDocument();
  });

  it("says neutrally that an approved proposal is gone, and reads the map and the run again", async () => {
    let reads = 0;
    stub(({ method, url }) => {
      if (url.includes("/decision")) return Response.json({ error: "This Relationship Discovery Run is no longer current." }, { status: 404 });
      if (method === "GET") reads += 1;
      return Response.json({ run: reads === 1 ? snapshot() : null });
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    await user.click(await screen.findByRole("checkbox", { name: /^Feature 1 / }));
    await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
    await user.click(screen.getByRole("button", { name: "Approve 1 Connection" }));
    const outcome = await screen.findByText(/This proposal is no longer current: it was approved or discarded elsewhere, or it expired\./);
    expect(outcome).not.toHaveTextContent("was not changed");
    expect(refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reads).toBe(2));
  });

  it("does not call a discard successful when another tab approved the proposal first", async () => {
    let reads = 0;
    stub(({ method, url }) => {
      if (url.includes("/decision")) return Response.json({ error: "This Relationship Discovery Run is no longer current." }, { status: 404 });
      if (method === "GET") reads += 1;
      return Response.json({ run: reads === 1 ? snapshot() : null });
    });
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    await user.click(await screen.findByRole("button", { name: "Discard proposal" }));
    expect(await screen.findByText(/This proposal is no longer current/)).toBeInTheDocument();
    expect(screen.queryByText("The proposal was discarded. Nothing was written.")).not.toBeInTheDocument();
    expect(refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reads).toBe(2));
  });

  // Review finding 3: a poll answered late must not change which run Cancel stops.
  it("cancels the run it shows, even when a late poll answers for an earlier one", async () => {
    const a = snapshot({ id: "run-a", phase: "running", step: "scanning", proposal: null });
    const b = snapshot({ id: "run-b", phase: "running", step: "evaluating", proposal: null });
    let lateA: (response: Response) => void = () => {};
    let gets = 0;
    const deletes: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          deletes.push(String(input));
          return Response.json({ run: { ...b, phase: "cancelled" } });
        }
        gets += 1;
        // The mount read shows run A; its first poll is answered only after run B is on screen.
        if (gets === 1) return Response.json({ run: a });
        if (gets === 2) return new Promise<Response>((resolve) => (lateA = resolve));
        return Response.json({ run: b });
      }),
    );
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    expect(await screen.findByText(/Waiting for the Agent's decisions/, undefined, { timeout: 4_000 })).toBeInTheDocument();
    // Wait for the late answer to be read rather than for a fixed time, which
    // a loaded runner can outlast (COD-327).
    const late = Response.json({ run: a });
    const read = vi.spyOn(late, "text");
    lateA(late);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await act(async () => {
      await read.mock.results[0]!.value;
    });
    expect(screen.getByText(/Waiting for the Agent's decisions/)).toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(deletes).toEqual(["/api/workspaces/relationship-discovery?id=ws&runId=run-b"]));
  });

  // Review finding 4: the confirmation sends what it names, and nothing behind it changes that.
  it("freezes the selection while the confirmation is open, and keeps a submitted approval from being backed out of", async () => {
    let answer: (response: Response) => void = () => {};
    const decisions: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/decision")) {
          decisions.push(JSON.parse(String(init!.body)));
          return new Promise<Response>((resolve) => (answer = resolve));
        }
        return Response.json({ run: snapshot({}, [row(1), row(2)]) });
      }),
    );
    const user = userEvent.setup();
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    const first = await screen.findByRole("checkbox", { name: /^Feature 1 / });
    await user.click(first);
    await user.click(screen.getByRole("button", { name: "Approve selected (1)" }));
    const dialog = screen.getByRole("alertdialog", { name: "Approve 1 Connection?" });

    // Unticking the row behind the open confirmation does nothing.
    expect(first).toBeDisabled();
    await user.click(first);
    expect(first).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^Feature 2 / })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Discard proposal" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Approve 1 Connection" })).toBeEnabled();

    await user.click(within(dialog).getByRole("button", { name: "Approve 1 Connection" }));
    // Submitted: neither Escape nor Cancel backs out while the approval runs.
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    answer(Response.json({ approved: true, revision: `sha256:${"b".repeat(32)}`, connectionIds: ["01M9RV000000000000000000C1"] }));
    expect(await screen.findByText("1 Connection added to the Workspace map.")).toBeInTheDocument();
    expect(decisions).toEqual([
      { action: "approve", runId: "relationship-discovery-1", seenWorkspaceRevision: REVISION, candidateIds: [id(1)] },
    ]);
  });

  it("reads totals from an incomplete scan as lower bounds, and names its gaps and skips", async () => {
    pending(
      snapshot({
        diagnostics: diagnostics({
          discovered: 12, lowerBound: true, duplicateApproved: 2, duplicateUnverified: 1, deferredByCalls: 4, remainingUnattempted: 4,
          samplesOmitted: 3, pairsDeferred: 1, incompleteRouteRequests: 2, unresolvedOwnership: 1, gaps: [{ kind: "incomplete-scan", member: "shop-api" }], gapsOmitted: 5,
          budgetStop: "request-limit",
        }),
      }),
    );
    render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    const review = (await screen.findByRole("list", { name: "Discovered candidates" })).closest("[data-discovery-review]") as HTMLElement;
    expect(review).toHaveTextContent("The scan was incomplete, so every total read off it is a lower bound.");
    expect(review).toHaveTextContent("The scan found at least 12 candidates.");
    expect(review).toHaveTextContent("Skipped because the Workspace map already holds them: at least 2 approved Connections and at least 1 unverified Connection.");
    expect(review).toHaveTextContent("Deferred: 0 for the token budget, 0 for the row limit, 4 for the request limit; 4 not attempted.");
    expect(review).toHaveTextContent("Omitted: 3 evidence samples not shown.");
    // Review finding 5: a pair past the retention limit was compared and matched, not left unexamined.
    expect(review).toHaveTextContent("Matched and omitted: at least 1 request and route pair past what the scan keeps.");
    expect(review).not.toHaveTextContent("did not compare");
    expect(review).toHaveTextContent("Truncated: route matching stopped early for 2 requests.");
    // A count of nothing is left out rather than read as "at least 0".
    expect(review).toHaveTextContent("Requests: at least 1 request whose receiving member is unresolved.");
    expect(review).not.toHaveTextContent("at least 0");
    expect(review).toHaveTextContent("The Agent stopped at its request limit.");
    expect(within(screen.getByRole("list", { name: "Discovery gaps" })).getByText(/shop-api was not fully scanned/)).toBeInTheDocument();
    expect(review).toHaveTextContent("5 more gaps not listed.");
  });

  it("renders hostile names, justifications and evidence as plain text", async () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const markdown = "**bold** [link](https://example.com) `code`";
    pending(
      snapshot({}, [
        row(1, {
          from: { ...row(1).from, featureName: hostile, memberName: markdown },
          justification: `${markdown} ${hostile}`,
          evidence: [pair({ previews: { caller: hostile, route: markdown, callerTruncated: false, routeTruncated: false } })],
        }),
      ]),
    );
    const { container } = render(<WorkspaceRelationshipDiscovery workspaceId="ws" state={STATE} />);
    const list = await screen.findByRole("list", { name: "Discovered candidates" });
    expect(container.querySelector("img")).toBeNull();
    expect(list.querySelector("strong:not(.font-semibold), a, code")).toBeNull();
    expect(within(list).getByRole("checkbox", { name: `${hostile} in ${markdown} calls Fulfil an order in shop-api` })).toBeInTheDocument();
    expect(list.querySelector("[data-justification]")).toHaveTextContent(`${markdown} ${hostile}`, { normalizeWhitespace: false });
    expect(within(list).getByText(hostile, { selector: "pre" })).toBeInTheDocument();
    expect(within(list).getByText(markdown, { selector: "pre" })).toBeInTheDocument();
  });
});
