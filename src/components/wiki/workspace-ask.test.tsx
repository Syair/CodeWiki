import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { workspaceAskCitationUrl } from "@/lib/wiki/workspace/workspace-url";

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

const OWNER: Record<string, string> = { [P1]: "m1", [P2]: "m2", [P3]: "m3" };
/** The opaque token of the checkout a member's Page was read from, as the route grounds it. */
const token = (memberId: string) => `${memberId}`.padEnd(64, "0");
const page = (projectId: string, memberId = OWNER[projectId]!) => ({
  projectId, pageId: PAGE, memberId, checkout: token(memberId), slug: "billing", title: "Billing",
  url: `/p/${projectId}/wiki/billing--${PAGE}`,
});
/** Where a citation chip leads: the Workspace's step that opens it only for its own member and checkout. */
const followed = (projectId: string, memberId = OWNER[projectId]!) =>
  workspaceAskCitationUrl("w1", { memberId, projectId, url: `/p/${projectId}/wiki/billing--${PAGE}`, checkout: token(memberId) });
/** The authority the shell read with its roster; the faked answers are read under it. */
const ROSTER = "a".repeat(64);

function answered(projectIds: string[], over: Partial<Coverage> = {}): WorkspaceAskResponse {
  return {
    status: "answered", scope: { kind: "workspace", workspaceId: "w1" }, agent: null, authority: ROSTER,
    answer: "Billing is shared.",
    pages: projectIds.map((projectId) => page(projectId)),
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
  authority = ROSTER,
  onAskPage = false,
  children,
}: {
  members?: WorkspaceAskMemberOption[] | null;
  authority?: string | null;
  onAskPage?: boolean;
  children: ReactNode;
}) {
  return (
    <WorkspaceAskProvider workspace={{ id: "w1", name: "Shop" }} members={members} authority={authority} onAskPage={onAskPage}>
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
    expect(cited).toHaveAttribute("href", followed(P2));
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
    const field = screen.getByRole("textbox", { name: "Question" });
    await user.type(field, "Only these?");
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(calls).toHaveLength(1);
    await user.keyboard("{Enter}");
    expect(calls[1]!.body).toMatchObject({ transcript: [] });

    await user.click(screen.getByRole("radio", { name: /All projects/ }));
    expect(calls[1]!.signal.aborted).toBe(true);
    await act(async () => calls[1]!.release(answered([P1])));
    expect(thread.textContent).toContain("Everyone?");
    expect(thread.textContent).not.toContain("Only these?");
    // A cancelled subset's question must never populate the all-members field.
    expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("");
    await user.click(screen.getByRole("radio", { name: "Only the projects checked below" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("Only these?"));
  });

  it("names two Pages of one title by project, and links each through its owner's citation step", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    await ask(user, "Billing?");
    await act(async () => calls[0]!.release(answered([P1, P2])));
    const thread = screen.getByRole("region", { name: "Conversation" });
    expect(within(thread).getByRole("link", { name: "Billing · shop-web" })).toHaveAttribute("href", followed(P1));
    expect(within(thread).getByRole("link", { name: "Billing · shop-api" })).toHaveAttribute("href", followed(P2));
    // The quote names its project too.
    expect(thread.textContent).toContain("Billing · shop-api");
    const rail = screen.getByRole("complementary", { name: "Pages in this conversation" });
    expect(within(rail).getByRole("region", { name: "Cited in shop-web" })).toBeInTheDocument();
    expect(within(rail).getByRole("region", { name: "Cited in shop-api" })).toBeInTheDocument();
  });

  it("sends the roster's authority with a first question, and sets aside an answer from a member the shell did not read as opening its id (COD-305 re-review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    // The shell read the shared id opening shop-web's checkout; the copy holds it too.
    const members: WorkspaceAskMemberOption[] = [
      { memberId: "a", name: "shop-web", projectId: P1, note: null },
      { memberId: "z", name: "shop-web-copy", projectId: null, note: "Links to its Project id open another checkout, so it is not searched." },
    ];
    render(
      <WorkspaceAskProvider workspace={{ id: "w1", name: "Shop" }} members={members} authority={"r".repeat(64)} onAskPage>
        <WorkspaceAskPage gap={null} />
      </WorkspaceAskProvider>,
    );
    await user.click(screen.getByRole("button", { name: /All projects/ }));
    await user.click(screen.getByRole("radio", { name: "Only the projects checked below" }));
    await ask(user, "Billing?");
    // Even the first question freezes the checkouts the shell showed.
    expect(calls[0]!.body.scope).toEqual({ kind: "workspace", workspaceId: "w1", projectIds: [P1], authority: "r".repeat(64) });
    // The id was rebound to the copy before the server read it: an answer read from the copy is not shown as shop-web's.
    const rows = coverage().members;
    await act(async () =>
      calls[0]!.release({
        ...answered([]),
        authority: "r".repeat(64),
        pages: [page(P1, "z")],
        quotes: [],
        coverage: { ...coverage(), members: [
          { ...rows[2]!, memberId: "a", projectId: P1, name: "shop-web", gaps: ["opens-elsewhere"] },
          { ...rows[0]!, memberId: "z", projectId: P1, name: "shop-web-copy" },
        ] },
      }),
    );
    const thread = screen.getByRole("region", { name: "Conversation" });
    expect(thread.textContent).not.toContain("Billing is shared.");
    expect(thread.textContent).toContain("set aside");
    expect(router.refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("Billing?"));
  });

  it("names a citation by the member that supplied it when two checkouts share its Project id, and drops the turn when the id is rebound (COD-305 review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    const twin = (bound: "a" | "z"): WorkspaceAskMemberOption[] => [
      { memberId: "a", name: "shop-web", projectId: bound === "a" ? P1 : null, note: bound === "a" ? null : "Links to its Project id open another checkout, so it is not searched." },
      { memberId: "z", name: "shop-web-copy", projectId: bound === "z" ? P1 : null, note: bound === "z" ? null : "Links to its Project id open another checkout, so it is not searched." },
    ];
    const view = (bound: "a" | "z") => (
      <Shell members={twin(bound)} onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>
    );
    const { rerender } = render(view("a"));
    await ask(user, "Billing?");
    const rows = coverage().members;
    await act(async () =>
      calls[0]!.release({
        ...answered([]),
        pages: [page(P1, "a")],
        quotes: [{ page: page(P1, "a"), quote: "Invoices are sent nightly.", verified: true }],
        // The copy's row comes last: a label by Project id alone would name it.
        coverage: { ...coverage(), members: [
          { ...rows[0]!, memberId: "a", projectId: P1, name: "shop-web" },
          { ...rows[2]!, memberId: "z", projectId: P1, name: "shop-web-copy", gaps: ["opens-elsewhere"] },
        ] },
      }),
    );
    const thread = screen.getByRole("region", { name: "Conversation" });
    expect(within(thread).getByRole("link", { name: "Billing · shop-web" })).toHaveAttribute("href", followed(P1, "a"));
    expect(thread.textContent).not.toContain("Billing · shop-web-copy");
    expect(within(screen.getByRole("complementary", { name: "Pages in this conversation" })).getByRole("region", { name: "Cited in shop-web" })).toBeInTheDocument();

    // The id is rebound to the copy: another scope, so the turn read from shop-web is neither shown nor sent.
    rerender(view("z"));
    expect(thread.textContent).not.toContain("Billing?");
    await ask(user, "Again?");
    expect(calls[1]!.body.transcript).toEqual([]);
    expect(calls[1]!.body.scope).toEqual({ kind: "workspace", workspaceId: "w1", authority: ROSTER });
  });

  it("reads the members again when the server says the Workspace changed, and resends no earlier turn (COD-305 review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    await ask(user, "First?");
    await act(async () => calls[0]!.release(answered([P1])));
    await ask(user, "Second?");
    expect(calls[1]!.body).toMatchObject({ scope: { authority: "a".repeat(64) }, transcript: [{ question: "First?" }] });
    await act(async () =>
      calls[1]!.release({
        status: "failed", reason: "scope-changed", message: "Workspace membership or the wiki evidence changed during this turn.",
        scope: { kind: "workspace", workspaceId: "w1" }, authority: "b".repeat(64), agent: null, coverage: coverage(),
      }),
    );
    expect(router.refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("Second?"));
    expect(document.querySelector("[data-ask-scope-changed]")).not.toBeNull();
    expect(document.querySelector("[data-ask-restart]")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Send question" }));
    expect(calls[2]!.body.transcript).toEqual([]);
    // Not the last answer's authority: the roster's, which a real shell has just read again.
    expect(calls[2]!.body.scope).toMatchObject({ authority: ROSTER });
  });

  it("asks nothing until the shell holds an authority read with its roster (COD-305 third review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell authority={null} onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    const note = document.querySelector("[data-ask-unchecked]")!;
    expect(note.textContent).toContain("could not be checked just now, so nothing can be asked yet");
    expect(screen.getByRole("textbox", { name: "Question" })).toBeDisabled();
    await user.click(within(note as HTMLElement).getByRole("button", { name: "Read the checkouts again" }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it("shows the server's own failure when it could not read the scope, not a change of members (COD-305 third review)", async () => {
    const user = userEvent.setup();
    const calls = heldFetch();
    render(
      <Shell onAskPage>
        <WorkspaceAskPage gap={null} />
      </Shell>,
    );
    await ask(user, "Billing?");
    await act(async () =>
      calls[0]!.release({
        status: "failed", reason: "scope-unavailable",
        message: "Workspace membership or canonical project links could not be checked.",
        scope: { kind: "workspace", workspaceId: "w1" }, authority: null, agent: null,
        coverage: { ...coverage(), members: [] },
      }),
    );
    const thread = screen.getByRole("region", { name: "Conversation" });
    expect(thread.querySelector("[data-ask-outcome='scope-unavailable']")!.textContent).toContain(
      "Workspace membership or canonical project links could not be checked.",
    );
    expect(thread.textContent).not.toContain("members changed");
    expect(document.querySelector("[data-ask-restart]")).toBeNull();
    expect(document.querySelector("[data-ask-scope-changed]")).toBeNull();
    expect(router.refresh).not.toHaveBeenCalled();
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
    expect(note.textContent).toContain("Workspace Ask needs an API Agent. Claude Code is a CLI Agent");
    expect(within(note as HTMLElement).getByRole("link", { name: "Open Model setup" })).toHaveAttribute("href", "/models");
    expect(screen.getByRole("textbox", { name: "Question" })).toBeEnabled();
    // An API Agent is set up, so the Workspace Ask control is offered in place.
    expect(document.querySelector("[data-agent-field]")!.textContent).toBe("Workspace Ask");
    await user.type(screen.getByRole("textbox", { name: "Question" }), "x{Enter}");
    expect(screen.getByRole("button", { name: "Send question" })).toBeDisabled();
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
