import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { Connection, ConnectionId, External } from "@/lib/wiki/workspace/workspace-map-file";
import type { WorkspaceConnection } from "@/lib/wiki/workspace/workspace-map";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/workspace/map", useRouter: () => ({ refresh }) }));

const client = vi.hoisted(() => ({ reviewEntry: vi.fn() }));
vi.mock("@/lib/wiki/workspace/workspace-client", () => client);

import { WorkspaceReview } from "./workspace-review";

const W = newFeatureId() as string as ProjectId;
const CHECKOUT = { projectId: W, featureId: newFeatureId(), name: "Check out", memberName: "shop-web" };
const QUEUE: External = { key: "sqs:orders", kind: "queue", name: "Orders queue", note: "", unverified: true };
const CHECKED: External = { key: "stripe", kind: "third-party-api", name: "Stripe", note: "" };
const PUBLISHES: Connection = {
  connectionId: newFeatureId() as string as ConnectionId,
  from: { kind: "feature", projectId: W, featureId: CHECKOUT.featureId },
  to: { kind: "external", key: QUEUE.key },
  verb: "publishes-to",
  note: "Every order.",
  evidence: [],
  unverified: true,
};
const VIEW: WorkspaceConnection = {
  connection: PUBLISHES,
  from: { kind: "feature", feature: CHECKOUT },
  to: { kind: "external", key: QUEUE.key, name: QUEUE.name, externalKind: "queue" },
};
const STATE: WorkspaceMapState = { status: "ok", externals: [QUEUE, CHECKED], connections: [PUBLISHES], handOvers: [], revision: "sha256:aaaa" };
const MEMBERS = [{ projectId: W, name: "shop-web" }];
const SENTENCE = "Check out in shop-web publishes to Orders queue.";

beforeEach(() => {
  refresh.mockReset();
  client.reviewEntry.mockReset();
});
afterEach(cleanup);

describe("WorkspaceReview", () => {
  it("lists what an Agent wrote apart, and nothing a person has checked", () => {
    render(<WorkspaceReview workspaceId="ws1" state={STATE} connections={[VIEW]} members={MEMBERS} />);
    const section = within(screen.getByRole("region", { name: "Written by an Agent, not verified" }));
    expect(section.getByRole("list", { name: "Externals waiting for review" }).textContent).toContain("Orders queue");
    expect(section.queryByText("Stripe")).toBeNull();
    expect(section.getByRole("list", { name: "Connections waiting for review" }).textContent).toContain("Every order.");
    expect(section.getByRole("button", { name: `Approve: ${SENTENCE}` })).toBeTruthy();
  });

  it("renders nothing while nothing waits", () => {
    const { container } = render(
      <WorkspaceReview workspaceId="ws1" state={{ ...STATE, externals: [CHECKED], connections: [] }} connections={[]} members={MEMBERS} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("approves one on the revision it read, and shows the check that failed", async () => {
    const user = userEvent.setup();
    client.reviewEntry.mockResolvedValueOnce({ ok: false, status: 400, error: "The External Orders queue (sqs:orders) is not verified yet; approve it first." });
    render(<WorkspaceReview workspaceId="ws1" state={STATE} connections={[VIEW]} members={MEMBERS} />);

    await user.click(screen.getByRole("button", { name: `Approve: ${SENTENCE}` }));
    expect(client.reviewEntry).toHaveBeenCalledWith("ws1", "sha256:aaaa", { connectionId: PUBLISHES.connectionId }, "approve");
    expect(screen.getByRole("alert").textContent).toContain("approve it first");
    expect(refresh).not.toHaveBeenCalled();

    client.reviewEntry.mockResolvedValueOnce({ ok: true, data: { externals: [CHECKED], connections: [], revision: "sha256:bbbb" } });
    await user.click(screen.getByRole("button", { name: "Approve: Orders queue" }));
    expect(client.reviewEntry).toHaveBeenLastCalledWith("ws1", "sha256:aaaa", { key: "sqs:orders" }, "approve");
    expect(refresh).toHaveBeenCalled();
  });

  it("rejects an External after naming the Connections that go with it", async () => {
    const user = userEvent.setup();
    client.reviewEntry.mockResolvedValue({ ok: true, data: { externals: [CHECKED], connections: [], revision: "sha256:bbbb" } });
    render(<WorkspaceReview workspaceId="ws1" state={STATE} connections={[VIEW]} members={MEMBERS} />);

    await user.click(screen.getByRole("button", { name: "Reject: Orders queue" }));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText(/This Connection is removed with it/)).toBeTruthy();
    expect(dialog.getByText(`${SENTENCE} Not verified.`)).toBeTruthy();
    expect(client.reviewEntry).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Reject and remove" }));
    expect(client.reviewEntry).toHaveBeenCalledWith("ws1", "sha256:aaaa", { key: "sqs:orders" }, "reject");
  });

  it("lists an Agent's cross-member Hand-over as a sentence, and approves it by its two ends", async () => {
    const user = userEvent.setup();
    client.reviewEntry.mockResolvedValue({ ok: true, data: { externals: [], connections: [], handOvers: [], revision: "sha256:bbbb" } });
    const A = newFeatureId() as string as ProjectId;
    const handOver = { from: { projectId: W, featureId: CHECKOUT.featureId }, to: { projectId: A, featureId: newFeatureId() }, unverified: true as const };
    const checked = { from: handOver.from, to: { projectId: A, featureId: newFeatureId() } };
    render(
      <WorkspaceReview
        workspaceId="ws1"
        state={{ ...STATE, externals: [CHECKED], connections: [], handOvers: [handOver, checked] }}
        connections={[]}
        handOvers={[
          { handOver, from: { ...handOver.from, name: "Check out", memberName: "shop-web" }, to: { ...handOver.to, name: "Fulfil an order", memberName: "shop-api" } },
          { handOver: checked, from: { ...checked.from, name: "Check out", memberName: "shop-web" }, to: { ...checked.to, name: "Refund", memberName: "shop-api" } },
        ]}
        members={MEMBERS}
      />,
    );

    const list = screen.getByRole("list", { name: "Hand-overs waiting for review" });
    expect(list.textContent).toContain("Check out in shop-web goes on to Fulfil an order in shop-api");
    expect(list.textContent).not.toContain("Refund");
    await user.click(screen.getByRole("button", { name: "Approve: Check out in shop-web goes on to Fulfil an order in shop-api" }));
    expect(client.reviewEntry).toHaveBeenCalledWith("ws1", "sha256:aaaa", { from: handOver.from, to: handOver.to }, "approve");
  });
});
