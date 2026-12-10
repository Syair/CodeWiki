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

import { WorkspaceView, type WorkspaceViewSection } from "./workspace-view";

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
const NO_RELATION: SystemDiagram = { members: [], externals: { count: 0, problem: null }, arrows: [], layout: { width: 0, height: 0, boxes: {}, arrows: {} }, labels: {} };

const SHOP = { id: "w1", name: "Shop", location: "/home/me/workspaces/shop", members: MEMBERS, system: NO_RELATION, gap: null };

function renderView(section: WorkspaceViewSection = "overview") {
  render(<WorkspaceView section={section} selected={SHOP} projects={MEMBERS.map(({ path, name }) => ({ path, name }))} />);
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


describe("WorkspaceView Overview", () => {
  it("names the Workspace and offers its search, without the member list or any write", () => {
    renderView("overview");
    expect(screen.getByRole("heading", { level: 1, name: "Shop" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Projects" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Delete|Edit projects|Rename|Move)$/ })).not.toBeInTheDocument();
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

  it("opens each hit at its member's own project address, and switches no project", async () => {
    const user = userEvent.setup();
    renderView();
    await searchFor(user, "checkout");

    expect(screen.getByRole("link", { name: /Cart screen/ })).toHaveAttribute(
      "href",
      `/p/${FRONTEND}/wiki/cart-screen--CART?h=Submitting`,
    );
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

  it("points a Workspace with no save location to its Settings, and keeps search working", () => {
    render(<WorkspaceView section="overview" selected={{ ...SHOP, location: null }} projects={[]} />);
    expect(screen.getByRole("link", { name: "Pick one in Settings" })).toHaveAttribute("href", "/w/w1/settings");
    expect(screen.getByRole("searchbox")).toBeInTheDocument();
  });
});

describe("WorkspaceView Projects", () => {
  it("lists every member with its own Trunk basis, and names what is wrong with each", () => {
    renderView("projects");

    const members = screen.getByRole("list", { name: "Projects" });
    expect(within(members).getAllByText("origin/main@3f2a9c01be47")).toHaveLength(2);
    expect(within(members).getByText("Checkout is off the trunk")).toBeInTheDocument();
    expect(within(members).getByText("Not searched")).toBeInTheDocument();
    expect(within(members).getByText("Source root not found: /repo/worker")).toBeInTheDocument();
    // The app's current project is not this Workspace's business.
    expect(screen.queryByText("current project")).not.toBeInTheDocument();
  });

  it("replaces the member list, and sends nothing else", async () => {
    const user = userEvent.setup();
    renderView("projects");
    await user.click(screen.getByRole("button", { name: "Edit projects" }));
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    // The unreadable member is still registered, so it stays ticked.
    expect(screen.getByRole("checkbox", { name: /worker/ })).toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: /backend/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    expect(JSON.parse(String((patch![1] as RequestInit).body))).toEqual({
      id: "w1",
      members: ["/repo/frontend", "/repo/worker"],
    });
  });

  it("keeps a Workspace with no save location read-only", () => {
    render(<WorkspaceView section="projects" selected={{ ...SHOP, location: null }} projects={[]} />);
    expect(screen.queryByRole("button", { name: "Edit projects" })).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Projects" })).toBeInTheDocument();
  });
});

describe("WorkspaceView Settings", () => {
  it("renames the Workspace and sends only its name, so no member is dropped", async () => {
    const user = userEvent.setup();
    renderView("settings");
    await user.click(screen.getByRole("button", { name: "Rename" }));
    const name = screen.getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Checkout");
    await user.click(screen.getByRole("button", { name: "Save" }));

    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    expect(JSON.parse(String((patch![1] as RequestInit).body))).toEqual({ id: "w1", name: "Checkout" });
  });

  it("shows where a workspace is saved, and moves it to the folder typed", async () => {
    const user = userEvent.setup();
    renderView("settings");
    expect(screen.getByText("/home/me/workspaces/shop")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Move" }));
    await user.type(screen.getByLabelText("Save location"), "/srv/shop");
    await user.click(screen.getByRole("button", { name: "Move workspace" }));

    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    expect(JSON.parse(String((patch![1] as RequestInit).body))).toEqual({ id: "w1", location: "/srv/shop" });
  });

  it("deletes the Workspace after a confirmation, and goes to the Workspace list", async () => {
    const user = userEvent.setup();
    renderView("settings");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = screen.getByRole("alertdialog", { name: /Delete the workspace “Shop”/ });
    await user.click(within(dialog).getByRole("button", { name: "Delete workspace" }));

    const del = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "DELETE");
    expect(JSON.parse(String((del![1] as RequestInit).body))).toEqual({ id: "w1" });
    expect(push).toHaveBeenCalledWith("/workspaces");
  });

  it("names a save location that cannot be read as a gap, and offers only its removal", () => {
    render(
      <WorkspaceView
        section="settings"
        selected={{
          id: "w1",
          name: "shop (cannot be read)",
          gap: { kind: "corrupt", location: "/srv/shop", message: "/srv/shop/workspace.json is not valid JSON." },
        }}
        projects={[]}
      />,
    );
    expect(screen.getByRole("heading", { name: /cannot be used/ })).toBeInTheDocument();
    expect(screen.getByText("/srv/shop/workspace.json is not valid JSON.")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Rename|Edit/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it("asks for a save location for a workspace that has none, and keeps it read-only until then", async () => {
    const user = userEvent.setup();
    render(<WorkspaceView section="settings" selected={{ ...SHOP, location: null }} projects={[]} />);
    const prompt = screen.getByRole("region", { name: "Pick a save location for Shop" });
    expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument();

    await user.type(within(prompt).getByLabelText("Save location"), "/home/me/workspaces/shop");
    await user.click(within(prompt).getByRole("button", { name: "Save it here" }));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    expect(JSON.parse(String((patch![1] as RequestInit).body))).toEqual({ id: "w1", location: "/home/me/workspaces/shop" });
  });
});

describe("WorkspaceView on a Workspace whose save location cannot be read", () => {
  it.each(["overview", "projects"] as const)("names the gap on its %s and sends the reader to Settings", (section) => {
    render(
      <WorkspaceView
        section={section}
        selected={{ id: "w1", name: "shop (cannot be read)", gap: { kind: "folder-missing", location: "/srv/shop", message: "gone" } }}
        projects={[]}
      />,
    );
    expect(screen.getByRole("heading", { name: "Save location is gone" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Delete it in Settings" })).toHaveAttribute("href", "/w/w1/settings");
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });
});
