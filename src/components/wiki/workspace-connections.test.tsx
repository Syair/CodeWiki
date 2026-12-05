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

const client = vi.hoisted(() => ({
  addConnection: vi.fn(),
  editConnection: vi.fn(),
  removeConnection: vi.fn(),
  reverifyConnection: vi.fn(),
  addExternal: vi.fn(),
  editExternal: vi.fn(),
  removeExternal: vi.fn(),
}));
vi.mock("@/lib/wiki/workspace/workspace-client", () => client);

import { WorkspaceConnections } from "./workspace-connections";
import { WorkspaceExternals } from "./workspace-externals";

const W = newFeatureId() as string as ProjectId;
const A = newFeatureId() as string as ProjectId;
const CHECKOUT = { projectId: W, featureId: newFeatureId(), name: "Check out", memberName: "shop-web" };
const FULFIL = { projectId: A, featureId: newFeatureId(), name: "Fulfil an order", memberName: "shop-api" };
const ORDER_SYNC: External = { key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "" };
const MEMBERS = [
  { projectId: W, name: "shop-web" },
  { projectId: A, name: "shop-api" },
];

const PUBLISHES: Connection = {
  connectionId: newFeatureId() as string as ConnectionId,
  from: { kind: "feature", projectId: W, featureId: CHECKOUT.featureId },
  to: { kind: "external", key: ORDER_SYNC.key },
  verb: "publishes-to",
  note: "On every order.",
  evidence: [],
};
const VIEW: WorkspaceConnection = {
  connection: PUBLISHES,
  from: { kind: "feature", feature: CHECKOUT },
  to: { kind: "external", key: ORDER_SYNC.key, name: ORDER_SYNC.name, externalKind: "workflow" },
};
const STATE: WorkspaceMapState = { status: "ok", externals: [ORDER_SYNC], connections: [], handOvers: [], revision: "sha256:aaaa" };

const editor = (state: WorkspaceMapState = STATE, connections: WorkspaceConnection[] = []) => (
  <WorkspaceConnections
    workspaceId="ws1"
    state={state}
    connections={connections}
    features={[CHECKOUT, FULFIL]}
    members={MEMBERS}
  />
);

beforeEach(() => {
  refresh.mockReset();
  for (const call of Object.values(client)) call.mockReset();
});
afterEach(cleanup);

describe("WorkspaceConnections", () => {
  it("adds a Connection with its ends, verb, note and a cited symbol, built on the revision it read", async () => {
    const user = userEvent.setup();
    client.addConnection.mockResolvedValue({ ok: true, data: { externals: [ORDER_SYNC], connections: [PUBLISHES], revision: "sha256:bbbb" } });
    render(editor());

    await user.click(screen.getByRole("button", { name: "Add Connection" }));
    const form = within(screen.getByRole("form", { name: "Add a Connection" }));
    await user.selectOptions(form.getByLabelText("From"), "Check out");
    await user.selectOptions(form.getByLabelText("Verb"), "publishes to");
    await user.selectOptions(form.getByLabelText("To"), "Order sync (n8n:order-sync)");
    await user.type(form.getByLabelText("Note"), "On every order.");
    expect(form.getByText(/Check out in shop-web publishes to Order sync\./)).toBeTruthy();
    await user.click(form.getByRole("button", { name: "Cite code" }));
    await user.type(form.getByLabelText("Path"), "src/publish.ts");
    await user.type(form.getByLabelText("Symbol or lines"), "publishOrder");
    await user.click(form.getByRole("button", { name: "Add Connection" }));

    expect(client.addConnection).toHaveBeenCalledWith("ws1", "sha256:aaaa", {
      from: { kind: "feature", projectId: W, featureId: CHECKOUT.featureId },
      to: { kind: "external", key: ORDER_SYNC.key },
      verb: "publishes-to",
      note: "On every order.",
      evidence: [{ projectId: W, reference: { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" } }],
    });
    expect(refresh).toHaveBeenCalled();
    expect(screen.queryByRole("form", { name: "Add a Connection" })).toBeNull();
  });

  it("says why two Features of one member cannot be joined, and offers no save", async () => {
    const user = userEvent.setup();
    render(
      <WorkspaceConnections
        workspaceId="ws1"
        state={STATE}
        connections={[]}
        features={[CHECKOUT, { ...CHECKOUT, featureId: newFeatureId(), name: "Pay" }]}
        members={MEMBERS}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Add Connection" }));
    const form = within(screen.getByRole("form", { name: "Add a Connection" }));
    await user.selectOptions(form.getByLabelText("From"), "Check out");
    await user.selectOptions(form.getByLabelText("To"), "Pay");
    expect(form.getByText(/Both ends are Features of one member/)).toBeTruthy();
    expect((form.getByRole("button", { name: "Add Connection" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the form open with the server's words when a citation does not resolve", async () => {
    const user = userEvent.setup();
    const message = "shop-web: src/publish.ts#nope: symbol does not resolve.";
    client.addConnection.mockResolvedValue({ ok: false, status: 400, error: message });
    render(editor());

    await user.click(screen.getByRole("button", { name: "Add Connection" }));
    const form = within(screen.getByRole("form", { name: "Add a Connection" }));
    await user.selectOptions(form.getByLabelText("From"), "Order sync (n8n:order-sync)");
    await user.selectOptions(form.getByLabelText("To"), "Fulfil an order");
    await user.click(form.getByRole("button", { name: "Add Connection" }));

    expect(form.getByRole("alert").textContent).toBe(message);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("lists each Connection as its sentence with its note, and edits or removes it by id", async () => {
    const user = userEvent.setup();
    client.editConnection.mockResolvedValue({ ok: true, data: { externals: [ORDER_SYNC], connections: [], revision: "sha256:cccc" } });
    client.removeConnection.mockResolvedValue({ ok: true, data: { externals: [ORDER_SYNC], connections: [], revision: "sha256:dddd" } });
    render(editor({ ...STATE, connections: [PUBLISHES] }, [VIEW]));

    const item = within(screen.getByRole("list", { name: "Every Connection" }).querySelector<HTMLElement>("li")!);
    expect(item.getByText("On every order.")).toBeTruthy();
    expect(item.getByText(/No code cited/)).toBeTruthy();

    await user.click(item.getByRole("button", { name: "Edit: Check out in shop-web publishes to Order sync." }));
    const form = within(screen.getByRole("form", { name: "Edit the Connection" }));
    await user.selectOptions(form.getByLabelText("Verb"), "triggers");
    await user.click(form.getByRole("button", { name: "Save Connection" }));
    expect(client.editConnection).toHaveBeenCalledWith(
      "ws1",
      "sha256:aaaa",
      PUBLISHES.connectionId,
      expect.objectContaining({ verb: "triggers", note: "On every order." }),
    );

    await user.click(screen.getByRole("button", { name: "Remove: Check out in shop-web publishes to Order sync." }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove Connection" }));
    expect(client.removeConnection).toHaveBeenCalledWith("ws1", "sha256:cccc", PUBLISHES.connectionId);
  });

  it("names the Connections that go with an External before its removal is confirmed", async () => {
    const user = userEvent.setup();
    render(<WorkspaceExternals workspaceId="ws1" state={{ ...STATE, connections: [PUBLISHES] }} connections={[VIEW]} />);

    await user.click(screen.getByRole("button", { name: "Remove Order sync" }));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText("This Connection is removed with it:")).toBeTruthy();
    expect(dialog.getByText("Check out in shop-web publishes to Order sync.")).toBeTruthy();
  });
});

describe("Drift on a Connection's evidence", () => {
  const reference = { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" } as const;
  const capture = {
    state: "captured",
    contentHash: "h1",
    snapshot: { commit: "0123456789ab", clean: true },
    capturedAt: "2026-12-04T09:00:00.000Z",
  } as unknown as Connection["evidence"][number]["capture"];
  const cited: Connection = { ...PUBLISHES, evidence: [{ projectId: W, reference, capture }] };
  const judged = (status: "stale" | "broken" | "fresh"): WorkspaceConnection => ({
    ...VIEW,
    connection: cited,
    verdict: {
      state: status,
      evidence: [{ projectId: W, reference, status, reason: `Reads ${status} at commit 0123456.` }],
    },
  });

  it("marks a Connection whose cited code changed, names the citation, and re-verifies it on the revision it read", async () => {
    const user = userEvent.setup();
    client.reverifyConnection.mockResolvedValue({ ok: true, data: { externals: [ORDER_SYNC], connections: [cited], revision: "sha256:cccc" } });
    render(editor(STATE, [judged("stale")]));

    const item = within(screen.getByRole("list", { name: "Every Connection" }));
    expect(item.getByText("Stale evidence")).toBeTruthy();
    expect(item.getByText("Reads stale at commit 0123456.")).toBeTruthy();
    await user.click(item.getByRole("button", { name: /^Re-verify: Check out in shop-web publishes to Order sync\. Its evidence is Stale/ }));
    expect(client.reverifyConnection).toHaveBeenCalledWith("ws1", "sha256:aaaa", PUBLISHES.connectionId);
    expect(refresh).toHaveBeenCalled();
  });

  it("offers no re-verify for Broken evidence, which is edited instead, nor for Fresh evidence", () => {
    const { unmount } = render(editor(STATE, [judged("broken")]));
    expect(screen.getByText("Broken evidence")).toBeTruthy();
    expect(screen.getByText(/edit the Connection to cite where the code is now/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Re-verify/ })).toBeNull();
    unmount();
    render(editor(STATE, [judged("fresh")]));
    expect(screen.queryByText(/ evidence$/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Re-verify/ })).toBeNull();
  });
});
