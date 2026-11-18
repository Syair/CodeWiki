import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceMemberStatus } from "@/lib/wiki/workspace/members";
import type { WorkspaceSearchAnswer } from "@/lib/wiki/workspace/workspace-search";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/wiki",
  useRouter: () => ({ refresh: vi.fn(), push }),
}));

import { WorkspaceView } from "./workspace-view";

const member = (over: Partial<WorkspaceMemberStatus> & { name: string }): WorkspaceMemberStatus => ({
  identity: `/repo/${over.name}`,
  path: `/repo/${over.name}`,
  gap: null,
  pages: 4,
  trunkBasis: "origin/main@3f2a9c01be47",
  basisFailure: null,
  head: "3f2a9c01be47",
  offTrunk: false,
  ...over,
});

const MEMBERS = [
  member({ name: "frontend" }),
  member({ name: "backend", offTrunk: true, head: "aaaaaaaaaaaa" }),
  member({
    name: "worker",
    gap: { kind: "source-missing", message: "Source root not found: /repo/worker" },
    pages: null,
    trunkBasis: null,
    head: null,
    offTrunk: null,
  }),
];

const ANSWER: WorkspaceSearchAnswer = {
  members: [
    {
      identity: "/repo/frontend",
      name: "frontend",
      path: "/repo/frontend",
      gap: null,
      pages: [
        {
          id: "CART",
          slug: "cart-screen",
          pageTitle: "Cart screen",
          heading: "Submitting",
          passage: "posts the checkout form",
          missing: [],
        },
      ],
      capabilities: [],
      failures: [],
    },
    {
      identity: "/repo/backend",
      name: "backend",
      path: "/repo/backend",
      gap: null,
      pages: [
        {
          id: null,
          slug: "orders-api",
          pageTitle: "Orders API",
          heading: null,
          passage: "validates a checkout",
          missing: [],
        },
      ],
      capabilities: [],
      failures: [],
    },
    {
      identity: "/repo/worker",
      name: "worker",
      path: "/repo/worker",
      gap: { kind: "source-missing", message: "Source root not found: /repo/worker" },
      pages: [],
      capabilities: [],
      failures: [],
    },
  ],
};

function renderView() {
  render(
    <WorkspaceView
      workspaces={[{ id: "w1", name: "Shop" }]}
      selected={{ id: "w1", name: "Shop", members: MEMBERS }}
      projects={MEMBERS.map(({ path, name }) => ({ path, name }))}
      currentPath="/repo/frontend"
    />,
  );
}

let fetchMock: ReturnType<typeof vi.fn>;
const assign = vi.fn();

beforeEach(() => {
  push.mockClear();
  assign.mockClear();
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/workspaces/search")) {
      return new Response(JSON.stringify(ANSWER), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("location", { ...window.location, assign });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function searchFor(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByRole("searchbox"), text);
  await user.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByRole("status");
}

describe("WorkspaceView", () => {
  it("lists every member with its own Trunk basis, and names what is wrong with each", () => {
    renderView();

    expect(screen.getAllByText("origin/main@3f2a9c01be47")).toHaveLength(2);
    expect(screen.getByText("Checkout is off the trunk")).toBeInTheDocument();
    expect(screen.getByText("Not searched")).toBeInTheDocument();
    expect(screen.getByText("Source root not found: /repo/worker")).toBeInTheDocument();
    expect(screen.getByText("current project")).toBeInTheDocument();
  });

  it("groups results by member and says which member was not searched", async () => {
    const user = userEvent.setup();
    renderView();
    await searchFor(user, "checkout");

    expect(screen.getByRole("status")).toHaveTextContent(
      "2 results for “checkout” in 2 of 3 members · 1 not searched",
    );
    const frontend = screen.getByRole("region", { name: "Results in frontend" });
    expect(within(frontend).getByText("Cart screen")).toBeInTheDocument();
    const worker = screen.getByRole("region", { name: "Results in worker" });
    expect(within(worker).getByText(/Not searched\. Source root not found/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/workspaces/search?id=w1&q=checkout",
      expect.anything(),
    );
  });

  it("opens a hit in the current project without switching", async () => {
    const user = userEvent.setup();
    renderView();
    await searchFor(user, "checkout");

    await user.click(screen.getByRole("button", { name: /Cart screen/ }));

    expect(push).toHaveBeenCalledWith("/wiki/cart-screen--CART?h=Submitting");
    expect(assign).not.toHaveBeenCalled();
  });

  it("switches the current project before opening another member's hit", async () => {
    const user = userEvent.setup();
    renderView();
    await searchFor(user, "checkout");

    await user.click(screen.getByRole("button", { name: /Orders API/ }));

    const switched = fetchMock.mock.calls.find(([url]) => String(url) === "/api/projects/current");
    expect(switched).toBeDefined();
    expect(JSON.parse(String((switched?.[1] as RequestInit).body))).toEqual({ path: "/repo/backend" });
    expect(assign).toHaveBeenCalledWith("/wiki/orders-api");
    expect(push).not.toHaveBeenCalled();
  });

  it("offers to create a workspace when there is none", () => {
    render(<WorkspaceView workspaces={[]} selected={null} projects={[]} currentPath={null} />);
    expect(screen.getByText(/No workspace yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /New workspace/ })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });
});
