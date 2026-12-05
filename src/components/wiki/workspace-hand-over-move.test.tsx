import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { HandOverMovePlan } from "@/lib/wiki/workspace/hand-over-move";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/workspace/map", useRouter: () => ({ refresh }) }));

const client = vi.hoisted(() => ({ moveHandOversIntoWorkspace: vi.fn() }));
vi.mock("@/lib/wiki/workspace/workspace-client", () => client);

import { WorkspaceHandOverMove } from "./workspace-hand-over-move";

const [WEB, API, PAY] = [newFeatureId(), newFeatureId(), newFeatureId()] as unknown as ProjectId[];
const end = (projectId: ProjectId, name: string | null, memberName: string | null) => ({ projectId, featureId: newFeatureId(), name, memberName });
const PLAN: HandOverMovePlan = {
  moves: [{ member: "/work/web", from: end(WEB, "Log in", "web"), to: end(API, "Issue a session", "api"), unverified: true }],
  unplaced: [
    {
      member: "/work/web",
      from: end(WEB, "Log in", "web"),
      to: end(PAY, null, null),
      unverified: false,
      reason: `No Workspace on this machine holds both web and project ${PAY}. It stays in web's Feature map.`,
    },
  ],
  basis: { workspace: "none", members: { "/work/web": "sha256:web" } },
  problem: null,
};

beforeEach(() => {
  refresh.mockReset();
  client.moveHandOversIntoWorkspace.mockReset();
});
afterEach(cleanup);

describe("WorkspaceHandOverMove", () => {
  it("shows what will move and what cannot be placed, with why, and writes nothing until it is confirmed", async () => {
    const user = userEvent.setup();
    client.moveHandOversIntoWorkspace.mockResolvedValue({ ok: true, data: { moved: 1, revision: "sha256:aaaa", left: [] } });
    render(<WorkspaceHandOverMove workspaceId="ws1" plan={PLAN} />);

    const moving = screen.getByRole("list", { name: "Hand-overs that will move into this Workspace" });
    expect(moving.textContent).toContain("Log in in web goes on to Issue a session in api");
    expect(moving.textContent).toContain("unverified, and stays so");
    const staying = screen.getByRole("list", { name: "Hand-overs this Workspace cannot place" });
    expect(staying.textContent).toContain(`Log in in web goes on to Feature ${PLAN.unplaced[0]!.to.featureId} in project ${PAY}`);
    expect(staying.textContent).toContain("It stays in web's Feature map.");

    await user.click(screen.getByRole("button", { name: "Move 1 Hand-over here…" }));
    expect(client.moveHandOversIntoWorkspace).not.toHaveBeenCalled();
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText(/taken out of the Feature map of web/)).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Move them" }));

    expect(client.moveHandOversIntoWorkspace).toHaveBeenCalledWith("ws1", PLAN.basis);
    expect(screen.getByRole("status").textContent).toContain("1 Hand-over was moved into this Workspace.");
    expect(refresh).toHaveBeenCalled();
  });

  it("says why a move was refused, and keeps the plan to look at again", async () => {
    const user = userEvent.setup();
    client.moveHandOversIntoWorkspace.mockResolvedValue({ ok: false, status: 409, error: "A member's Feature map changed since the move was shown." });
    render(<WorkspaceHandOverMove workspaceId="ws1" plan={PLAN} />);

    await user.click(screen.getByRole("button", { name: "Move 1 Hand-over here…" }));
    await user.click(screen.getByRole("button", { name: "Move them" }));

    expect(screen.getByRole("alert").textContent).toContain("changed since the move was shown");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("renders nothing while no member's map holds one, and offers no move while the Workspace's file cannot take it", () => {
    const { container } = render(<WorkspaceHandOverMove workspaceId="ws1" plan={{ ...PLAN, moves: [], unplaced: [] }} />);
    expect(container.innerHTML).toBe("");
    cleanup();
    render(<WorkspaceHandOverMove workspaceId="ws1" plan={{ ...PLAN, problem: "The file is corrupt." }} />);
    expect((screen.getByRole("button", { name: "Move 1 Hand-over here…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("The file is corrupt.");
  });
});
