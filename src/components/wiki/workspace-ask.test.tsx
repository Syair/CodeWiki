import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import type { WorkspaceAskMemberOption, WorkspaceAskResponse } from "@/lib/wiki/ask/workspace-contract";

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  // A Workspace URL names no project, so the link layer leaves every href as it is.
  usePathname: () => "/w/w1/map",
}));
vi.mock("./agent-model-control", () => ({
  AgentModelBadge: () => <span>Using DeepSeek</span>,
  AgentModelField: ({ label }: { label: string }) => <span data-agent-field>{label}</span>,
}));
const agents = vi.hoisted(() => ({ selected: "deepseek" }));
vi.mock("./use-agents", async () => {
  const { detectedAgent, stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () =>
      stubAgentChoice({
        agents: [
          detectedAgent({ id: "deepseek", name: "DeepSeek", transport: "api" }),
          detectedAgent({ id: "claude", name: "Claude Code", transport: "cli" }),
        ],
        selection: { agentId: agents.selected, model: "", effort: "" },
      }),
  };
});

import { _resetAskConversation } from "./ask-store";
import { AskAboutThis, WorkspaceAskOverlay, WorkspaceAskProvider } from "./workspace-ask";
import { WorkspaceAskPage } from "./workspace-ask-page";

const P1 = "01M9WA0000000000000000000A";
const P2 = "01M9WA0000000000000000000B";
const P3 = "01M9WA0000000000000000000C";
const FEATURE = "01M9WA00000000000000000FEA";
const PAGE = "01M9WA000000000000000000PG";
const MEMBERS: WorkspaceAskMemberOption[] = [
  { memberId: "m1", name: "shop-web", projectId: P1, note: null },
  { memberId: "m2", name: "shop-api", projectId: P2, note: null },
  { memberId: "m3", name: "legacy", projectId: null, note: "Its wiki has no usable Project id, so its Pages cannot be cited." },
];
const SUBJECT = { kind: "feature", projectId: P1, featureId: FEATURE, name: "Check out", memberName: "shop-web" } as const;

type Coverage = WorkspaceAskResponse["coverage"];
function coverage(search: Record<string, "matched" | "no-matches" | "not-searched" | "unavailable"> = {}): Coverage {
  const status = { m1: "matched", m2: "matched", m3: "unavailable", ...search } as const;
  return {
    members: [
      ["m1", P1, "shop-web"],
      ["m2", P2, "shop-api"],
      ["m3", null, "legacy"],
    ].map(([memberId, projectId, name]) => ({
      memberId: memberId!, projectId, name: name!, search: status[memberId as "m1"],
      gaps: memberId === "m3" ? ["project-id-unavailable" as const] : [],
      pagesListed: 1, pagesRead: 1, matches: 1, passagesSent: 1, truncated: false,
    })),
    limits: {} as Coverage["limits"],
    filesAttempted: 2, scanBytesCharged: 0, toolCalls: 0, evidenceChars: 0, requests: 1, discardedReferences: 0,
    partial: true,
  };
}

const page = (projectId: string) => ({
  projectId, pageId: PAGE, slug: "billing", title: "Billing", url: `/p/${projectId}/wiki/billing--${PAGE}`,
});

function answered(projectIds: string[], over: Partial<Coverage> = {}): WorkspaceAskResponse {
  return {
    status: "answered", scope: { kind: "workspace", workspaceId: "w1" }, agent: null,
    answer: "Billing is shared.",
    pages: projectIds.map(page),
    quotes: [{ page: page(P2), quote: "Invoices are sent nightly.", verified: true }],
    coverage: { ...coverage(), ...over },
  };
}

/** A fetch whose answers the test releases one by one; each request's body and signal kept. */
function heldFetch() {
  const calls: { body: Record<string, unknown>; signal: AbortSignal; release: (body: unknown) => void }[] = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
    new Promise<Response>((resolve) => {
      calls.push({
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
        signal: init.signal!,
        release: (body) => resolve(Response.json(body)),
      });
    }));
  return calls;
}

function Shell({
  members = MEMBERS,
  onAskPage = false,
  children,
}: {
  members?: WorkspaceAskMemberOption[] | null;
  onAskPage?: boolean;
  children: ReactNode;
}) {
  return (
    <WorkspaceAskProvider workspace={{ id: "w1", name: "Shop" }} members={members} onAskPage={onAskPage}>
      {children}
    </WorkspaceAskProvider>
  );
}

const panel = () => screen.getByRole("region", { name: "Ask Shop" });

async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByRole("textbox", { name: "Question" }), text);
  await user.click(screen.getByRole("button", { name: "Send question" }));
}

beforeEach(() => {
  _resetAskConversation();
  agents.selected = "deepseek";
  router.push.mockClear();
  router.refresh.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Workspace Ask", () => {
  it("asks about a Feature with every project in scope and cites another member", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell>
        <AskAboutThis subject={SUBJECT} />
        <WorkspaceAskOverlay />
      </Shell>,
    );
    await user.click(screen.getByRole("button", { name: "Ask about this" }));
    // Opening moves focus to the panel's heading.
    expect(screen.getByRole("heading", { name: "Ask Shop" })).toHaveFocus();
    const scope = within(panel()).getByRole("button", { name: /All projects/ });
    expect(scope).toBeInTheDocument();
    expect(panel().querySelector("[data-ask-context]")!.textContent).toContain("Feature “Check out” in shop-web");
    expect(screen.getByRole("textbox", { name: "Question" })).toHaveAttribute("placeholder", expect.stringContaining("Check out"));

    await ask(user, "Where is it billed?");
    expect(calls[0]!.body).toMatchObject({
      question: "Where is it billed?",
      scope: { kind: "workspace", workspaceId: "w1" },
      context: { projectId: P1, featureId: FEATURE },
      transcript: [],
      agentId: "deepseek",
    });
    expect(calls[0]!.body.scope).not.toHaveProperty("projectIds");
    await act(async () => calls[0]!.release(answered([P2])));
    const cited = await within(panel()).findByRole("link", { name: "Billing · shop-api" });
    expect(cited).toHaveAttribute("href", `/p/${P2}/wiki/billing--${PAGE}`);
    expect(panel().textContent).toContain("Context: Feature “Check out” in shop-web");
  });

  it("clears the context without touching the scope", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell>
        <AskAboutThis subject={SUBJECT} />
        <WorkspaceAskOverlay />
      </Shell>,
    );
    await user.click(screen.getByRole("button", { name: "Ask about this" }));
    await user.click(within(panel()).getByRole("button", { name: "Clear context" }));
    expect(panel().querySelector("[data-ask-context]")).toBeNull();
    await ask(user, "Anything?");
    expect(calls[0]!.body).not.toHaveProperty("context");
  });

  it("offers no Ask about an External, which names no project", () => {
    render(
      <Shell>
        <AskAboutThis subject={{ kind: "external", key: "n8n:x", name: "Sync" }} />
        <AskAboutThis subject={{ kind: "connection", connectionId: "c", sentence: "A calls B.", features: [] }} />
      </Shell>,
    );
    expect(screen.queryByRole("button", { name: "Ask about this" })).toBeNull();
  });

  it("keeps the turns, the scope and a pending turn when the panel is promoted to the page", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    const view = (onAskPage: boolean) => (
      <Shell onAskPage={onAskPage}>
        {onAskPage && <WorkspaceAskPage gap={null} />}
        <WorkspaceAskOverlay />
      </Shell>
    );
    const { rerender } = render(view(false));
    await user.click(screen.getByRole("button", { name: "Ask this Workspace" }));
    await user.click(within(panel()).getByRole("button", { name: /All projects/ }));
    await user.click(within(panel()).getByRole("radio", { name: "Only the projects checked below" }));
    await user.click(within(panel()).getByRole("checkbox", { name: "shop-web" }));
    expect(within(panel()).getByRole("checkbox", { name: /legacy/ })).toBeDisabled();
    expect(within(panel()).getByRole("button", { name: /shop-api/ })).toBeInTheDocument();

    await ask(user, "First?");
    await act(async () => calls[0]!.release(answered([P2], { members: coverage().members.slice(1, 2) })));
    await ask(user, "Second?");
    expect(calls[1]!.body).toMatchObject({ scope: { projectIds: [P2] }, transcript: [{ question: "First?" }] });

    await user.click(within(panel()).getByRole("button", { name: "Open as full page" }));
    expect(router.push).toHaveBeenCalledWith("/w/w1/ask");
    rerender(view(true));
    expect(screen.queryByRole("region", { name: "Ask Shop" })).toBeNull();
    const thread = screen.getByRole("region", { name: "Conversation" });
    expect(thread.textContent).toContain("First?");
    expect(thread.textContent).toContain("Asking the wiki…");
    expect(screen.getByRole("button", { name: /shop-api, change the projects searched/ })).toBeInTheDocument();
    // Promotion is no cancellation: the pending turn lands on the page.
    expect(calls[1]!.signal.aborted).toBe(false);
    await act(async () => calls[1]!.release(answered([P2], { members: coverage().members.slice(1, 2) })));
    await waitFor(() => expect(thread.textContent).not.toContain("Asking the wiki…"));
    expect(thread.textContent).toContain("Second?");
  });

  it("opens each scope's own conversation and stops the turn of the scope left", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    const thread = screen.getByRole("region", { name: "Conversation" });
    await ask(user, "Everyone?");
    await act(async () => calls[0]!.release(answered([P1])));

    await user.click(screen.getByRole("button", { name: /All projects/ }));
    await user.click(screen.getByRole("radio", { name: "Only the projects checked below" }));
    expect(thread.textContent).not.toContain("Everyone?");
    await ask(user, "Only these?");
    expect(calls[1]!.body).toMatchObject({ transcript: [] });

    await user.click(screen.getByRole("radio", { name: /All projects/ }));
    expect(calls[1]!.signal.aborted).toBe(true);
    await act(async () => calls[1]!.release(answered([P1])));
    expect(thread.textContent).toContain("Everyone?");
    expect(thread.textContent).not.toContain("Only these?");
    // The stopped question is handed back to the field rather than lost.
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("Only these?"));
  });

  it("names two Pages of one title by project, and links each only where its id opens its checkout", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    await ask(user, "Billing?");
    const third = { ...coverage().members[2]!, projectId: P3, name: "shop-old", search: "matched" as const, gaps: [] };
    await act(async () =>
      calls[0]!.release(answered([P1, P2, P3], { members: [...coverage().members.slice(0, 2), third] })),
    );
    const thread = screen.getByRole("region", { name: "Conversation" });
    expect(within(thread).getByRole("link", { name: "Billing · shop-web" })).toHaveAttribute("href", `/p/${P1}/wiki/billing--${PAGE}`);
    expect(within(thread).getByRole("link", { name: "Billing · shop-api" })).toHaveAttribute("href", `/p/${P2}/wiki/billing--${PAGE}`);
    // Its id is not one the shell read as opening this member's checkout: named, not linked.
    expect(within(thread).queryByRole("link", { name: "Billing · shop-old" })).toBeNull();
    expect(thread.textContent).toContain("Billing · shop-old");
    // The quote names its project too.
    expect(thread.textContent).toContain("Billing · shop-api");
    const rail = screen.getByRole("complementary", { name: "Pages in this conversation" });
    expect(within(rail).getByRole("region", { name: "Cited in shop-web" })).toBeInTheDocument();
    expect(within(rail).getByRole("region", { name: "Cited in shop-api" })).toBeInTheDocument();
  });

  it("keeps unavailable and unsearched members apart from members with no matches", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    await ask(user, "Nothing?");
    await act(async () =>
      calls[0]!.release({
        status: "insufficient-evidence", scope: { kind: "workspace", workspaceId: "w1" }, agent: null,
        message: "The bounded wiki search found no usable passages.",
        coverage: coverage({ m1: "no-matches", m2: "not-searched" }),
      }),
    );
    const report = document.querySelector("[data-ask-coverage]")!;
    expect(report.textContent).toContain("Searched 1 of 3 projects · 1 unavailable · 1 not searched");
    const list = report.querySelector("dl")!;
    expect(list.textContent).toContain("Searched, no matchesshop-web");
    expect(list.textContent).toContain("Not searched (the turn ended first)shop-api");
    expect(list.textContent).toContain("Unavailablelegacy — its wiki has no usable Project id");
  });

  it.each([
    [[], "This Workspace has no projects yet."],
    [null, "This Workspace's save location cannot be read"],
    [[MEMBERS[2]!], "None of this Workspace's projects can be searched"],
  ] as const)("explains why nothing can be asked (%#)", (members, said) => {
    render(
      <Shell members={members as WorkspaceAskMemberOption[] | null} onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    expect(document.querySelector("[data-ask-blocked]")!.textContent).toContain(said);
    expect(screen.getByRole("textbox", { name: "Question" })).toBeDisabled();
  });

  it("says a CLI Agent cannot run Workspace Ask, and sends nothing", async () => {
    agents.selected = "claude";
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    const note = document.querySelector("[data-ask-agent-blocked]")!;
    expect(note.textContent).toContain("Workspace Ask needs an API Agent. The Ask profile uses Claude Code, a CLI Agent");
    expect(within(note as HTMLElement).getByRole("link", { name: "Open Model setup" })).toHaveAttribute("href", "/wiki/models");
    expect(screen.getByRole("textbox", { name: "Question" })).toBeDisabled();
    // An API Agent is set up: the Ask profile's own control is offered in place.
    expect(document.querySelector("[data-agent-field]")!.textContent).toBe("Ask profile");
    await user.type(screen.getByRole("textbox", { name: "Question" }), "x");
    expect(calls).toHaveLength(0);
  });

  it("asks nothing with a subset whose checked projects all stopped being searchable", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    const view = (members: WorkspaceAskMemberOption[]) => (
      <Shell members={members} onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>
    );
    const { rerender } = render(view(MEMBERS));
    await user.click(screen.getByRole("button", { name: /All projects/ }));
    await user.click(screen.getByRole("radio", { name: "Only the projects checked below" }));
    await user.click(screen.getByRole("checkbox", { name: "shop-web" }));
    // shop-api's id now opens another checkout: the subset is not widened to every member.
    rerender(view([MEMBERS[0]!, { ...MEMBERS[1]!, note: "Links to its Project id open another checkout, so it is not searched." }, MEMBERS[2]!]));
    expect(screen.getByText(/None of the checked projects can be searched now/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Question" })).toBeDisabled();
    expect(calls).toHaveLength(0);
  });

  it("returns focus to its opener on close, or to the Ask button when the opener is gone, and stops only its turn", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    const view = (opener: boolean) => (
      <Shell>
        {opener && <AskAboutThis subject={SUBJECT} />}
        <WorkspaceAskOverlay />
      </Shell>
    );
    const { rerender } = render(view(true));
    await user.click(screen.getByRole("button", { name: "Ask about this" }));
    await ask(user, "Pending?");
    await user.keyboard("{Escape}");
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(screen.getByRole("button", { name: "Ask about this" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Ask about this" }));
    rerender(view(false));
    await user.click(within(panel()).getByRole("button", { name: "Close Ask" }));
    expect(screen.getByRole("button", { name: "Ask this Workspace" })).toHaveFocus();
  });
});
