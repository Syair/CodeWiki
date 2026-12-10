import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/workspaces",
  useRouter: () => ({ refresh: vi.fn(), push }),
}));

import { WorkspaceList } from "./workspace-list";

const PROJECTS = [
  { path: "/repo/frontend", name: "frontend" },
  { path: "/repo/backend", name: "backend" },
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  push.mockClear();
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "new id" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WorkspaceList", () => {
  it("links every Workspace at its own URL, a gap named rather than hidden", () => {
    render(
      <WorkspaceList
        workspaces={[
          { id: "w1", name: "Shop", members: 2, gap: null },
          { id: "team/docs", name: "docs (cannot be read)", members: null, gap: "folder-missing" },
        ]}
        projects={PROJECTS}
      />,
    );
    const list = screen.getByRole("list", { name: "Workspaces on this machine" });
    const shop = within(list).getByRole("link", { name: /Shop/ });
    expect(shop).toHaveAttribute("href", "/w/w1");
    expect(shop).toHaveTextContent("2 projects");
    const gap = within(list).getByRole("link", { name: /docs/ });
    expect(gap).toHaveAttribute("href", "/w/team%2Fdocs");
    expect(gap).toHaveTextContent("Save location is gone");
  });

  it("offers to create one when there is none, and opens the new one at its own URL", async () => {
    const user = userEvent.setup();
    render(<WorkspaceList workspaces={[]} projects={PROJECTS} />);
    expect(screen.getByText(/No workspace yet/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /New workspace/ }));
    await user.type(screen.getByLabelText("Name"), "Checkout");
    await user.click(within(screen.getByRole("group", { name: "Projects" })).getByRole("checkbox", { name: /frontend/ }));
    await user.type(screen.getByLabelText("Save location"), "/home/me/workspaces/checkout");
    await user.click(screen.getByRole("button", { name: "Create workspace" }));

    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((post![1] as RequestInit).body))).toEqual({
      name: "Checkout",
      members: ["/repo/frontend"],
      location: "/home/me/workspaces/checkout",
    });
    expect(push).toHaveBeenCalledWith("/w/new%20id");
  });

  it("says no project is registered yet inside the form, rather than failing", async () => {
    const user = userEvent.setup();
    render(<WorkspaceList workspaces={[]} projects={[]} />);
    await user.click(screen.getByRole("button", { name: /New workspace/ }));
    expect(screen.getByText(/No project is registered yet/)).toBeInTheDocument();
  });
});
