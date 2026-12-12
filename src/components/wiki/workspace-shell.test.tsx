import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Project, ProjectIdOpening, Registry } from "@/lib/projects/registry";
import type { WorkspaceMapRunSnapshot } from "@/lib/wiki/map-generation/workspace-run";

let segment: string | null = null;
let search = "";
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  // A Workspace URL names no project, so the link layer leaves every href as it is.
  usePathname: () => "/w/w1/settings",
  useRouter: () => ({ refresh, push: vi.fn() }),
  useSelectedLayoutSegment: () => segment,
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/components/wiki/agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return { useAgents: () => stubAgentChoice({ selection: { agentId: "codex", model: "gpt-5.6-sol", effort: "medium" } }) };
});

import { ProjectSwitcher } from "@/components/project-switcher";
import { WorkspaceMapGeneration } from "./workspace-map-generation";
import { WorkspaceMissing, WorkspaceShell } from "./workspace-shell";

afterEach(() => {
  search = "";
  segment = null;
  vi.unstubAllGlobals();
  refresh.mockClear();
});

function renderShell() {
  render(
    <WorkspaceShell workspace={{ id: "w1", name: "Shop", gap: false }} askMembers={[]}>
      <p>screen</p>
    </WorkspaceShell>,
  );
  return screen.getByRole("navigation", { name: "Workspace sections" });
}

describe("WorkspaceShell", () => {
  it.each([null, "map", "projects"])("keeps the selection from %j only between the three map-related screens", (from) => {
    segment = from;
    const place = "?m=01M7PK86KVDGX0ZMQ0XSJ84VEA&f=01M7PK86KVDGX0ZMQ0XSJ84VEB";
    search = place + "&q=test&checkout=secret";
    const nav = within(renderShell());
    const link = (name: string) => nav.getByRole("link", { name }).getAttribute("href");
    expect(link("Overview")).toBe("/w/w1" + place);
    expect(link("Feature Map")).toBe("/w/w1/map" + place);
    expect(link("Projects")).toBe("/w/w1/projects" + place);
    expect(link("Search")).toBe("/w/w1/search");
    expect(link("Ask")).toBe("/w/w1/ask");
    expect(link("Impact")).toBe("/w/w1/impact");
    expect(link("Settings")).toBe("/w/w1/settings");
  });

  it("never interprets citation fields as a map selection", () => {
    segment = "ask";
    search = "?c=01M7PK86KVDGX0ZMQ0XSJ84VEA&x=echo";
    expect(within(renderShell()).getByRole("link", { name: "Feature Map" })).toHaveAttribute("href", "/w/w1/map");
  });

  it("navigates the Workspace's own screens, Ask among them", () => {
    const nav = renderShell();
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Overview", "/w/w1"],
      ["Feature Map", "/w/w1/map"],
      ["Search", "/w/w1/search"],
      ["Ask", "/w/w1/ask"],
      ["Impact", "/w/w1/impact"],
      ["Projects", "/w/w1/projects"],
      ["Settings", "/w/w1/settings"],
    ]);
    expect(screen.getByRole("link", { name: "All workspaces" })).toHaveAttribute("href", "/workspaces");
    expect(screen.getByText("screen")).toBeInTheDocument();
  });

  it.each([
    [null, "Overview"],
    ["map", "Feature Map"],
    ["search", "Search"],
    ["ask", "Ask"],
    ["impact", "Impact"],
    ["projects", "Projects"],
    ["settings", "Settings"],
  ])("marks the screen under segment %j as the current one", (under, label) => {
    segment = under;
    const nav = renderShell();
    expect(within(nav).getByRole("link", { current: "page" })).toHaveTextContent(label);
  });

  it("draws no wiki tree", () => {
    renderShell();
    expect(document.querySelector("#wiki-navigation")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Wiki views" })).not.toBeInTheDocument();
  });
});

describe("WorkspaceMissing", () => {
  it("names the id it was asked for and opens nothing in its place", () => {
    render(<WorkspaceMissing id="gone-123" />);
    expect(screen.getByRole("heading", { level: 1, name: "This workspace is not on this machine" })).toBeInTheDocument();
    expect(screen.getByText("gone-123")).toBeInTheDocument();
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/workspaces"]);
  });
});

const BETA_ID = `01M7E2E${"0".repeat(18)}B`;
const GAMMA_ID = `01M7E2E${"0".repeat(18)}G`;
const REGISTRY: Registry & {
  projects: (Project & { projectId: string | null; projectIdOpens: ProjectIdOpening })[];
} = {
  projects: [
    { path: "/repo/alpha", name: "Alpha", addedAt: "2026-07-01T00:00:00.000Z", projectId: null, projectIdOpens: null },
    {
      path: "/repo/beta",
      name: "Beta",
      addedAt: "2026-07-01T00:00:00.000Z",
      projectId: BETA_ID,
      projectIdOpens: { kind: "self" },
    },
    // A copy of Beta that kept its id, while the id is bound to Beta: a link to the id opens Beta.
    {
      path: "/repo/beta-copy",
      name: "Beta copy",
      addedAt: "2026-07-01T00:00:00.000Z",
      projectId: BETA_ID,
      projectIdOpens: { kind: "elsewhere", path: "/repo/beta" },
    },
    // Two checkouts hold Gamma's id and none was chosen.
    {
      path: "/repo/gamma",
      name: "Gamma",
      addedAt: "2026-07-01T00:00:00.000Z",
      projectId: GAMMA_ID,
      projectIdOpens: { kind: "ambiguous" },
    },
  ],
  currentPath: "/repo/alpha",
};

/**
 * The header around a Workspace screen is the app's, but a Workspace is inside
 * no project: what it offers there navigates and edits the registry, and
 * writes nothing into any project's wiki (COD-301 review).
 */
describe("the project chrome around a Workspace", () => {
  function stubRegistry() {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () =>
      Response.json(REGISTRY),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("offers no wiki output location, migration or Project id in the switcher, only a way to each project's own wiki", async () => {
    stubRegistry();
    const user = userEvent.setup();
    render(<ProjectSwitcher initial={REGISTRY} />);
    await user.click(screen.getByRole("button", { name: /switch project/i }));

    expect(screen.queryByRole("button", { name: /Edit wiki output location/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Migrate now|Create Project id|Save \(no move\)/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Beta to manage its wiki" })).toHaveAttribute(
      "href",
      `/p/${BETA_ID}/wiki/features`,
    );
    // A project with no Project id has no URL of its own: picking it is how it opens.
    expect(screen.queryByRole("link", { name: "Open Alpha to manage its wiki" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Alpha" })).toBeInTheDocument();
  });

  it("offers a project's own wiki only where its Project id opens that very checkout", async () => {
    stubRegistry();
    const user = userEvent.setup();
    render(<ProjectSwitcher initial={REGISTRY} />);
    await user.click(screen.getByRole("button", { name: /switch project/i }));

    expect(screen.queryByRole("button", { name: "Change checkout for links" })).not.toBeInTheDocument();
    const links = screen.getAllByRole("link", { name: /to manage its wiki$/ });
    expect(links.map((link) => [link.getAttribute("aria-label"), link.getAttribute("href")])).toEqual([
      ["Open Beta to manage its wiki", `/p/${BETA_ID}/wiki/features`],
    ]);
    // The copy's id is bound to Beta, so the same href would open Beta's wiki: no link, and why.
    const copy = screen.getByRole("button", { name: "Remove Beta copy" }).closest("li")!;
    const why = within(copy).getByText(/Links to its Project id open/);
    expect(why).toHaveTextContent("/repo/beta");
    // Picking the copy would open the shared id's URL, which is Beta's: no such advice.
    expect(copy).not.toHaveTextContent(/pick|switch to/i);
    const gamma = screen.getByRole("button", { name: "Remove Gamma" }).closest("li")!;
    expect(within(gamma).getByText(/Several checkouts here hold its Project id/)).toBeInTheDocument();
    expect(within(gamma).queryByRole("link")).not.toBeInTheDocument();
  });

  it("keeps the Workspace tab where it is when the default project is removed, and reads its data again", async () => {
    const fetchMock = stubRegistry();
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const user = userEvent.setup();
    render(<ProjectSwitcher initial={REGISTRY} />);
    await user.click(screen.getByRole("button", { name: /switch project/i }));
    await user.click(screen.getByRole("button", { name: "Remove Alpha" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });

  it("sends a member skipped for having no Project id to its own wiki rather than writing one", async () => {
    const snapshot: WorkspaceMapRunSnapshot = {
      id: "workspace-feature-map-generation-1",
      projectPath: "workspace:w1",
      phase: "complete",
      agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
      startedAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      lastActivityAt: "2026-12-10T00:00:00.000Z",
      heartbeatAt: "2026-12-10T00:00:00.000Z",
      workspaceId: "w1",
      workspaceName: "Shop",
      members: [
        {
          identity: "/repo/alpha",
          name: "Alpha",
          path: "/repo/alpha",
          projectId: null,
          status: "skipped",
          trigger: null,
          step: null,
          failedStep: null,
          runId: null,
          addedFeatures: null,
          skip: { kind: "no-project-id", message: "This wiki has no Project id." },
          error: null,
          usage: { calls: 0, promptTokens: 0, outputTokens: 0 },
        },
      ],
      usage: { calls: 0, promptTokens: 0, outputTokens: 0 },
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ run: snapshot })));
    render(
      <WorkspaceShell workspace={{ id: "w1", name: "Shop", gap: false }} askMembers={[]}>
        <WorkspaceMapGeneration
          workspaceId="w1"
          members={[
            {
              identity: "/repo/alpha",
              name: "Alpha",
              path: "/repo/alpha",
              gap: null,
              pages: 3,
              trunkBasis: null,
              basisFailure: null,
              head: null,
              offTrunk: null,
            },
          ]}
        />
      </WorkspaceShell>,
    );

    expect(await screen.findByText("This wiki has no Project id.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create Project id" })).not.toBeInTheDocument();
    // Nothing in the row switches the default project: it says where the id is set.
    expect(screen.queryByRole("button", { name: /Open Alpha|Switch default/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Alpha needs a Project id/)).toHaveTextContent("project switcher");
  });
});
