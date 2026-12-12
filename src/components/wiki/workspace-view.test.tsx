import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MemberCard } from "@/lib/wiki/workspace/member-cards";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { SystemDiagram } from "@/lib/wiki/workspace/system-diagram";

const FRONTEND = "01M7PK86KVDGX0ZMQ0XSJ84VEA" as ProjectId;

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/w/w1",
  useRouter: () => ({ refresh: vi.fn(), push, prefetch: vi.fn() }),
}));
// The search entry is a GET form onto the Search screen; jsdom has no router for next/form's navigation.
vi.mock("next/form", () => ({
  default: ({ children, ...props }: React.ComponentProps<"form">) => <form {...props}>{children}</form>,
}));
vi.mock("@/components/wiki/agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return { useAgents: () => stubAgentChoice({ selection: { agentId: "codex", model: "gpt-5.6-sol", effort: "medium" } }) };
});

import { WorkspaceView, type ReadableSelection, type WorkspaceViewSection } from "./workspace-view";

const member = (over: Partial<MemberCard> & { name: string }): MemberCard => ({
  identity: `/repo/${over.name}`,
  path: `/repo/${over.name}`,
  gap: null,
  pages: 4,
  trunkBasis: "origin/main@3f2a9c01be47",
  basisFailure: null,
  head: "3f2a9c01be47",
  offTrunk: false,
  wikiUrl: null,
  wikiNote: null,
  map: "ok",
  features: 6,
  mapProblem: null,
  ...over,
});

const MEMBERS: MemberCard[] = [
  member({ name: "frontend", wikiUrl: `/p/${FRONTEND}/wiki/features` }),
  member({
    name: "backend",
    offTrunk: true,
    head: "aaaaaaaaaaaa",
    map: "none",
    features: null,
    wikiNote: "Its wiki has no Project id, so it has no address of its own yet.",
  }),
  member({
    name: "worker",
    gap: { kind: "source-missing", message: "Source root not found: /repo/worker" },
    pages: null,
    trunkBasis: null,
    head: null,
    offTrunk: null,
    map: null,
    features: null,
  }),
];

/** The members as the diagram draws them, with nothing between them: the diagram's own tests are its file's. */
const NO_RELATION: SystemDiagram = { members: [], externals: { count: 0, problem: null }, arrows: [], layout: { width: 0, height: 0, boxes: {}, arrows: {} }, labels: {} };

const SHOP: ReadableSelection = { id: "w1", name: "Shop", location: "/home/me/workspaces/shop", members: MEMBERS, system: NO_RELATION, gap: null };

function renderView(section: WorkspaceViewSection = "overview", selected: ReadableSelection = SHOP) {
  render(<WorkspaceView section={section} selected={selected} projects={MEMBERS.map(({ path, name }) => ({ path, name }))} />);
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  push.mockClear();
  // No generation run is held: the Overview's summary draws nothing.
  fetchMock = vi.fn(async (input: RequestInfo | URL) =>
    String(input).startsWith("/api/workspaces/feature-map")
      ? new Response(JSON.stringify({ run: null }), { status: 200 })
      : new Response(JSON.stringify({}), { status: 200 }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WorkspaceView Overview", () => {
  it("offers search and member links while the cross-member diagram is still being read", async () => {
    let finish!: (diagram: SystemDiagram) => void;
    const system = new Promise<SystemDiagram>(resolve => { finish = resolve; });
    await act(async () => renderView("overview", { ...SHOP, system }));
    expect(screen.getByRole("searchbox")).toBeVisible();
    expect(screen.getByRole("list", { name: "Projects at a glance" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Reading connections");
    await act(async () => { finish(NO_RELATION); });
    expect(screen.getByRole("heading", { name: "How the members relate" })).toBeVisible();
    expect(screen.queryByText(/Reading connections/)).toBeNull();
  });

  it("names the Workspace and its project count, and opens search on its own screen", () => {
    renderView("overview");
    expect(screen.getByRole("heading", { level: 1, name: "Shop" })).toBeInTheDocument();
    expect(screen.getByText(/^3 projects, each with its own wiki/)).toBeInTheDocument();
    const search = screen.getByRole("search");
    // A GET form onto the Search screen: the query goes in the URL, not into this screen's state.
    expect(search).toHaveAttribute("action", "/w/w1/search");
    expect(within(search).getByRole("searchbox")).toHaveAttribute("name", "q");
    // No results are drawn here, and no write is offered.
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Delete|Edit projects|Rename|Move|Generate project Feature maps)$/ })).not.toBeInTheDocument();
  });

  it("shows every member at a glance, a gap beside the readable ones, and is useful with no Feature map", () => {
    const noMaps = MEMBERS.map((m) => (m.gap ? m : { ...m, map: "none" as const, features: null }));
    renderView("overview", { ...SHOP, members: noMaps, system: null });
    const glance = screen.getByRole("list", { name: "Projects at a glance" });
    const rows = within(glance).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("frontend"),
      expect.stringContaining("backend"),
      expect.stringContaining("worker"),
    ]);
    expect(rows[0]).toHaveTextContent("No Feature map yet");
    expect(rows[2]).toHaveTextContent("Cannot be read");
    expect(screen.getByText(/2 of 3 projects can be read · 2 without a Feature map/)).toBeInTheDocument();
    // What to do about each is a link to the Projects screen, where it is done.
    expect(within(rows[0]!).getByRole("link", { name: /Generate it in Projects/ })).toHaveAttribute("href", "/w/w1/projects");
    expect(within(rows[2]!).getByRole("link", { name: /See why in Projects/ })).toHaveAttribute("href", "/w/w1/projects");
    // Search still works with no map anywhere.
    expect(screen.getByRole("search")).toBeInTheDocument();
  });

  it("offers generation only for a missing Feature map, and the repair for one that cannot be read", () => {
    const unreadable = member({
      name: "broken",
      map: "unreadable",
      features: null,
      mapProblem: "Its feature-map.json is not a Feature map: not valid JSON.",
    });
    renderView("overview", { ...SHOP, members: [MEMBERS[1]!, unreadable] });
    const [missing, broken] = within(screen.getByRole("list", { name: "Projects at a glance" })).getAllByRole("listitem");
    expect(within(missing!).getByRole("link")).toHaveTextContent("Generate it in Projects");
    expect(broken).toHaveTextContent("Feature map cannot be read");
    // Generation refuses to write over a map it cannot read: the link is to its repair details.
    expect(within(broken!).getByRole("link")).toHaveTextContent("See why in Projects");
    expect(broken).not.toHaveTextContent(/Generate/);
  });

  it("shows on Projects why a member's Feature map cannot be read", () => {
    const unreadable = member({
      name: "broken",
      map: "unreadable",
      features: null,
      mapProblem: "Its feature-map.json is not a Feature map: not valid JSON.",
    });
    renderView("projects", { ...SHOP, members: [unreadable] });
    const card = within(screen.getByRole("list", { name: "Projects" })).getByRole("listitem");
    expect(card).toHaveTextContent("· Feature map cannot be read");
    expect(card).toHaveTextContent("Its feature-map.json is not a Feature map: not valid JSON.");
  });

  it("opens a readable member's own wiki only where its card has a verified address", () => {
    renderView("overview");
    const glance = screen.getByRole("list", { name: "Projects at a glance" });
    expect(within(glance).getAllByRole("link", { name: /own wiki$/ }).map((link) => link.getAttribute("href"))).toEqual([
      `/p/${FRONTEND}/wiki/features`,
    ]);
  });

  it("points a Workspace with no save location to its Settings, and keeps search working", () => {
    renderView("overview", { ...SHOP, location: null });
    expect(screen.getByRole("link", { name: "Pick one in Settings" })).toHaveAttribute("href", "/w/w1/settings");
    expect(screen.getByRole("search")).toBeInTheDocument();
  });
});

describe("WorkspaceView Projects", () => {
  it("lists every member with its own Trunk basis, Feature map and wiki, and names what is wrong with each", () => {
    renderView("projects");

    const members = screen.getByRole("list", { name: "Projects" });
    expect(within(members).getAllByText("origin/main@3f2a9c01be47")).toHaveLength(2);
    expect(within(members).getByText("Checkout is off the trunk")).toBeInTheDocument();
    expect(within(members).getByText("Not searched")).toBeInTheDocument();
    expect(within(members).getByText("Source root not found: /repo/worker")).toBeInTheDocument();
    expect(within(members).getByText("· 6 Features")).toBeInTheDocument();
    expect(within(members).getByText("· No Feature map yet")).toBeInTheDocument();
    // A wiki link where the card has a verified address, and the reason in words where it has none.
    expect(within(members).getByRole("link", { name: "Open frontend's own wiki" })).toHaveAttribute(
      "href",
      `/p/${FRONTEND}/wiki/features`,
    );
    expect(within(members).getAllByRole("link", { name: /own wiki$/ })).toHaveLength(1);
    expect(within(members).getByText(/has no Project id, so it has no address/)).toBeInTheDocument();
    // The app's current project is not this Workspace's business.
    expect(screen.queryByText("current project")).not.toBeInTheDocument();
  });

  it("holds the Feature map generation controls", () => {
    renderView("projects");
    expect(screen.getByRole("region", { name: "Feature maps" })).toBeInTheDocument();
  });

  it("replaces the member list, says what is kept, and sends nothing else", async () => {
    const user = userEvent.setup();
    renderView("projects");
    await user.click(screen.getByRole("button", { name: "Edit projects" }));
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(screen.getByText(/stays registered, with its wiki, Pages and Feature map as they are/)).toBeInTheDocument();
    // The unreadable member is still registered, so it stays ticked.
    const picker = screen.getByRole("group", { name: "Projects" });
    expect(within(picker).getByRole("checkbox", { name: /worker/ })).toBeChecked();
    await user.click(within(picker).getByRole("checkbox", { name: /backend/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    expect(JSON.parse(String((patch![1] as RequestInit).body))).toEqual({
      id: "w1",
      members: ["/repo/frontend", "/repo/worker"],
    });
  });

  it("keeps a Workspace with no save location read-only", () => {
    renderView("projects", { ...SHOP, location: null });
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

  it("shows the exact save location and what it holds, and moves it to the folder typed", async () => {
    const user = userEvent.setup();
    renderView("settings");
    const location = document.querySelector("[data-save-location]") as HTMLElement;
    expect(within(location).getByText("/home/me/workspaces/shop")).toBeInTheDocument();
    expect(location).toHaveTextContent(/workspace\.json .* workspace-map\.json/);

    await user.click(screen.getByRole("button", { name: "Move" }));
    await user.type(screen.getByLabelText("Save location"), "/srv/shop");
    await user.click(screen.getByRole("button", { name: "Move workspace" }));

    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    expect(JSON.parse(String((patch![1] as RequestInit).body))).toEqual({ id: "w1", location: "/srv/shop" });
  });

  it("says removal touches only this machine's list, then deletes after a confirmation and goes to the list", async () => {
    const user = userEvent.setup();
    renderView("settings");
    const removal = screen.getByRole("region", { name: "Remove from this machine" });
    expect(removal).toHaveTextContent(/Its projects stay registered, with their wikis, Pages and Feature maps unchanged/);
    expect(removal).toHaveTextContent(/workspace\.json and workspace-map\.json, stay where they are/);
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
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Rename|Edit/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it("asks for a save location for a workspace that has none, and keeps it read-only until then", async () => {
    const user = userEvent.setup();
    renderView("settings", { ...SHOP, location: null });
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
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
  });
});
