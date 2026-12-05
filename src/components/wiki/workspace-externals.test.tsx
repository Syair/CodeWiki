import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/workspace/map", useRouter: () => ({ refresh }) }));

const client = vi.hoisted(() => ({ addExternal: vi.fn(), editExternal: vi.fn(), removeExternal: vi.fn() }));
vi.mock("@/lib/wiki/workspace/workspace-client", () => client);

import { WorkspaceExternals } from "./workspace-externals";

const ORDER_SYNC = { key: "n8n:order-sync", kind: "workflow" as const, name: "Order sync", note: "Pulls orders hourly." };
const STATE: WorkspaceMapState = { status: "ok", externals: [ORDER_SYNC], connections: [], handOvers: [], revision: "sha256:aaaa" };

beforeEach(() => {
  refresh.mockReset();
  for (const call of Object.values(client)) call.mockReset();
});
afterEach(cleanup);

describe("WorkspaceExternals", () => {
  it("adds an External built on the revision it read, and redraws the map", async () => {
    const user = userEvent.setup();
    const added = { key: "stripe", kind: "third-party-api" as const, name: "Stripe", note: "" };
    client.addExternal.mockResolvedValue({ ok: true, data: { externals: [ORDER_SYNC, added], revision: "sha256:bbbb" } });
    render(<WorkspaceExternals workspaceId="ws1" state={STATE} />);

    await user.click(screen.getByRole("button", { name: "Add External" }));
    const form = within(screen.getByRole("form", { name: "Add an External" }));
    await user.type(form.getByLabelText("Key"), "stripe");
    await user.selectOptions(form.getByLabelText("Kind"), "Third-party API");
    await user.type(form.getByLabelText("Name"), "Stripe");
    await user.click(form.getByRole("button", { name: "Add External" }));

    expect(client.addExternal).toHaveBeenCalledWith("ws1", "sha256:aaaa", added);
    expect(refresh).toHaveBeenCalled();
    expect(screen.queryByRole("form", { name: "Add an External" })).toBeNull();
    const list = within(screen.getByRole("list", { name: "Every External" }));
    expect(list.getAllByRole("listitem").map((item) => item.getAttribute("data-external"))).toEqual(["n8n:order-sync", "stripe"]);
  });

  it("keeps the form open with the server's words when a key is taken", async () => {
    const user = userEvent.setup();
    const message =
      "This Workspace already has an External with the key n8n:order-sync (Order sync). A key names one External; pick another.";
    client.addExternal.mockResolvedValue({ ok: false, status: 409, error: message });
    render(<WorkspaceExternals workspaceId="ws1" state={STATE} />);

    await user.click(screen.getByRole("button", { name: "Add External" }));
    const form = within(screen.getByRole("form", { name: "Add an External" }));
    await user.type(form.getByLabelText("Key"), "n8n:order-sync");
    await user.type(form.getByLabelText("Name"), "Again");
    await user.click(form.getByRole("button", { name: "Add External" }));

    expect(form.getByRole("alert").textContent).toBe(message);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("edits an External's kind, name and note, never its key", async () => {
    const user = userEvent.setup();
    client.editExternal.mockResolvedValue({
      ok: true,
      data: { externals: [{ ...ORDER_SYNC, name: "Order sync job" }], revision: "sha256:cccc" },
    });
    render(<WorkspaceExternals workspaceId="ws1" state={STATE} />);

    await user.click(screen.getByRole("button", { name: "Edit Order sync" }));
    const form = within(screen.getByRole("form", { name: "Edit Order sync" }));
    expect(form.getByLabelText("Key").hasAttribute("readonly")).toBe(true);
    await user.clear(form.getByLabelText("Name"));
    await user.type(form.getByLabelText("Name"), "Order sync job");
    await user.click(form.getByRole("button", { name: "Save External" }));

    expect(client.editExternal).toHaveBeenCalledWith("ws1", "sha256:aaaa", "n8n:order-sync", {
      kind: "workflow",
      name: "Order sync job",
      note: "Pulls orders hourly.",
    });
    expect(screen.getByText("Order sync job")).toBeTruthy();
  });

  it("removes an External only once the removal is confirmed", async () => {
    const user = userEvent.setup();
    client.removeExternal.mockResolvedValue({ ok: true, data: { externals: [], revision: "sha256:dddd" } });
    render(<WorkspaceExternals workspaceId="ws1" state={STATE} />);

    await user.click(screen.getByRole("button", { name: "Remove Order sync" }));
    expect(client.removeExternal).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove External" }));

    expect(client.removeExternal).toHaveBeenCalledWith("ws1", "sha256:aaaa", "n8n:order-sync");
    expect(screen.getByText(/No External yet/)).toBeTruthy();
  });

  it("offers nothing to change for a Workspace with no save location", () => {
    render(<WorkspaceExternals workspaceId="ws1" state={{ status: "no-location", message: "Pick a folder for it first." }} />);
    expect(screen.getByText("Pick a folder for it first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add External" })).toBeNull();
  });
});
