import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceMemberStatus } from "@/lib/wiki/workspace/members";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { SystemDiagram } from "@/lib/wiki/workspace/system-diagram";
import type { WorkspaceSearchAnswer } from "@/lib/wiki/workspace/workspace-search";

const FRONTEND = "01M7PK86KVDGX0ZMQ0XSJ84VEA" as ProjectId;
const BACKEND = "01M7PK86KVDGX0ZMQ0XSJ84VEB" as ProjectId;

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
      projectId: FRONTEND,
      unopenable: null,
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
      projectId: BACKEND,
      unopenable: null,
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
      projectId: null,
      unopenable: null,
      gap: { kind: "source-missing", message: "Source root not found: /repo/worker" },
      pages: [],
      capabilities: [],
      failures: [],
    },
  ],
};

/** The members as the diagram draws them, with nothing between them: the diagram's own tests are its file's. */
const NO_RELATION: SystemDiagram = { members: [], arrows: [], layout: { width: 0, height: 0, boxes: {}, arrows: {} }, labels: {} };

function renderView() {
  render(
    <WorkspaceView
      workspaces={[{ id: "w1", name: "Shop" }]}
      selected={{ id: "w1", name: "Shop", members: MEMBERS, system: NO_RELATION }}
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

  it("opens a hit at its member's own project address, the current project's included", async () => {
    const user = userEvent.setup();
    renderView();
    await searchFor(user, "checkout");

    expect(screen.getByRole("link", { name: /Cart screen/ })).toHaveAttribute(
      "href",
      `/p/${FRONTEND}/wiki/cart-screen--CART?h=Submitting`,
    );
    // Another member's hit opens under its own id, and nothing switches the current project.
    const orders = screen.getByRole("link", { name: /Orders API/ });
    expect(orders).toHaveAttribute("href", `/p/${BACKEND}/wiki/orders-api`);
    await user.click(orders);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/projects/current")).toBe(false);
  });

  it("says why a member's hits cannot be opened, and does not link them", async () => {
    const unopenable = "This wiki has no Project id yet, so its results cannot be opened under it.";
    ANSWER.members[1] = { ...ANSWER.members[1]!, projectId: null, unopenable };
    try {
      const user = userEvent.setup();
      renderView();
      await searchFor(user, "checkout");

      const backend = screen.getByRole("region", { name: "Results in backend" });
      expect(within(backend).getByText(new RegExp(`Results cannot be opened\\. ${unopenable}`))).toBeInTheDocument();
      expect(within(backend).getByText("Orders API")).toBeInTheDocument();
      expect(within(backend).queryByRole("link")).toBeNull();
    } finally {
      ANSWER.members[1] = { ...ANSWER.members[1]!, projectId: BACKEND, unopenable: null };
    }
  });

  it("offers to create a workspace when there is none", () => {
    render(<WorkspaceView workspaces={[]} selected={null} projects={[]} currentPath={null} />);
    expect(screen.getByText(/No workspace yet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /New workspace/ })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });
});
