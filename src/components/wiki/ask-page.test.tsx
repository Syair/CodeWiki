import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AskAnswer } from "@/lib/wiki/ask/ask";
import { _resetAskConversation } from "./ask-store";
import { AskPage } from "./ask-page";

vi.mock("./use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ agents: [], selection: { agentId: "claude", model: "sonnet", effort: "medium" } }),
  };
});

const PAGE_A = {
  id: "p-a",
  slug: "drift-detection",
  title: "Drift detection",
  url: "/wiki/drift-detection--p-a",
};
const PAGE_B = {
  id: "p-b",
  slug: "lag",
  title: "Lag",
  url: "/wiki/lag--p-b",
};

function stubAsk(pagesPerTurn: (typeof PAGE_A)[][]) {
  let turn = 0;
  const fetchMock = vi.fn(async () => {
    const pages = pagesPerTurn[Math.min(turn, pagesPerTurn.length - 1)];
    const body: AskAnswer & { agent: object } = {
      status: "answered",
      answer: `Answer ${turn++}`,
      pages,
      quotes: [{ quote: "Verbatim prose.", page: pages[0], verified: true }],
      degraded: false,
      agent: { id: "claude", model: "sonnet" },
    };
    return Response.json(body);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  _resetAskConversation();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function ask(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByLabelText("Question"), text);
  await user.click(screen.getByLabelText("Send question"));
}

describe("AskPage", () => {
  it("fills the question from a starting one without sending it", async () => {
    const user = userEvent.setup();
    const fetchMock = stubAsk([[PAGE_A]]);
    render(<AskPage topics={["Drift"]} />);
    await user.click(screen.getByRole("button", { name: "How does “Drift” work?" }));
    expect(screen.getByLabelText("Question")).toHaveValue("How does “Drift” work?");
    expect(screen.getByLabelText("Question")).toHaveFocus();
    expect(fetchMock).not.toHaveBeenCalled();

    await user.click(screen.getByLabelText("Send question"));
    await screen.findByText("Answer 0");
    expect(screen.queryByRole("list", { name: "Questions to start from" })).toBeNull();
  });

  it("shows evidence loss with a search action, apart from request failures", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      status: "insufficient-evidence", reason: "citations-lost", answer: "No cited Page could be verified.",
      pages: [], quotes: [], degraded: false, agent: { id: "codex" },
    })));
    render(<AskPage />);
    await ask(user, "What changed?");
    expect(await screen.findByText("Insufficient evidence")).toBeVisible();
    expect(screen.getByRole("button", { name: "Search the wiki" })).toBeEnabled();
    expect(screen.queryByText("Retry")).toBeNull();
  });

  it("leaves composing Enter and Shift+Enter alone and sends one ordinary Enter", async () => {
    const user = userEvent.setup();
    const calls = stubAsk([[PAGE_A]]);
    render(<AskPage />);
    const input = screen.getByLabelText("Question");
    await user.type(input, "pinyin");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    await user.keyboard("{Shift>}{Enter}{/Shift}next");
    expect(calls).not.toHaveBeenCalled();
    expect(input).toHaveValue("pinyin\nnext");
    await user.keyboard("{Enter}");
    await screen.findByText("Answer 0");
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("sends on Enter and renders quotes open by default", async () => {
    const user = userEvent.setup();
    stubAsk([[PAGE_A]]);
    render(<AskPage />);

    await user.type(screen.getByLabelText("Question"), "What is drift?{Enter}");
    await screen.findByText("Answer 0");
    // The full page has the room: sources are expanded without a click.
    expect(screen.getByText(/Verbatim prose\./)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /sources/i }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("aggregates cited Pages into the rail with counts", async () => {
    const user = userEvent.setup();
    stubAsk([[PAGE_A], [PAGE_A, PAGE_B]]);
    render(<AskPage />);

    await ask(user, "First question");
    await screen.findByText("Answer 0");
    await ask(user, "Second question");
    await screen.findByText("Answer 1");

    // PAGE_A cited twice, PAGE_B once — the rail counts across turns.
    expect(screen.getByText("cited in 2 answers")).toBeInTheDocument();
    expect(screen.getByText("cited in 1 answer")).toBeInTheDocument();
  });

  it("clears the conversation", async () => {
    const user = userEvent.setup();
    stubAsk([[PAGE_A]]);
    render(<AskPage />);

    await ask(user, "First question");
    await screen.findByText("Answer 0");

    await user.click(screen.getByRole("button", { name: /clear conversation/i }));
    expect(screen.queryByText("Answer 0")).not.toBeInTheDocument();
    expect(screen.getByText(/Ask a question that spans several Pages/)).toBeInTheDocument();
  });

  it("stays this project's, offering every Workspace that holds it as an explicit choice", () => {
    const { unmount } = render(
      <AskPage
        workspaces={[
          { id: "w1", name: "Shop" },
          { id: "w2", name: "Billing" },
        ]}
      />,
    );
    const choice = screen.getByRole("navigation", { name: "Ask across a Workspace" });
    expect(choice.textContent).toContain("Scope: this project.");
    // Several Workspaces hold it: each is offered, none chosen for the reader.
    expect(
      screen.getAllByRole("link", { name: /^Ask across/ }).map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Ask across Shop", "/w/w1/ask"],
      ["Ask across Billing", "/w/w2/ask"],
    ]);
    unmount();

    render(<AskPage workspaces={[]} />);
    expect(screen.queryByRole("navigation", { name: "Ask across a Workspace" })).toBeNull();
  });
});
