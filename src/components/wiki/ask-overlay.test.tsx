import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AskAnswer } from "@/lib/wiki/ask/ask";
import { OPEN_ASK_EVENT, _resetAskConversation } from "./ask-store";
import { AskOverlay } from "./ask-overlay";

const router = { push: vi.fn() };
const pathname = vi.hoisted(() => ({ current: "/wiki/coverage" }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => pathname.current,
}));

// The Agent selection is the "ask" feature profile's business, not this
// overlay's — stubbed to a fixed choice so the cases below are about what gets
// sent and rendered.
vi.mock("./use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ agents: [], selection: { agentId: "claude", model: "sonnet", effort: "medium" } }),
  };
});

const PAGE = {
  id: "p-drift",
  slug: "drift-detection",
  title: "Drift detection",
  url: "/wiki/drift-detection--p-drift",
};

function answer(overrides: Partial<AskAnswer> = {}): AskAnswer {
  return {
    status: "answered",
    answer: "Repair rewrites the drifted symbol.",
    pages: [PAGE],
    quotes: [],
    degraded: false,
    ...overrides,
  };
}

/** POST /api/ask as the overlay sees it; returns the mock for body assertions. */
function stubAsk(
  reply: (turn: number) => { body: unknown; status?: number } = () => ({
    body: { ...answer(), agent: { id: "claude", model: "sonnet" } },
  }),
) {
  let turn = 0;
  const fetchMock = vi.fn<
    (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  >(async () => {
    const { body, status = 200 } = reply(turn++);
    return Response.json(body, { status });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Every request body the overlay has posted, parsed. */
function postedBodies(fetchMock: ReturnType<typeof stubAsk>) {
  return fetchMock.mock.calls.map(
    ([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>,
  );
}

async function openAndAsk(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByLabelText("Question"), text);
  await user.click(screen.getByLabelText("Send question"));
}

beforeEach(() => {
  pathname.current = "/wiki/coverage";
  // The conversation lives in a module store shared with /wiki/ask; reset it
  // so turns don't leak between specs.
  _resetAskConversation();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AskOverlay", () => {
  it("posts the question with a transcript bounded to the last six turns", async () => {
    // Eight round trips of real per-keystroke typing is the slow part here;
    // `delay: null` types synchronously and keeps this test fast under load
    // instead of raising the timeout.
    const user = userEvent.setup({ delay: null });
    const fetchMock = stubAsk((turn) => ({
      body: {
        ...answer({ answer: `Answer ${turn}` }),
        agent: { id: "claude", model: "sonnet" },
      },
    }));
    render(<AskOverlay />);
    await user.click(screen.getByLabelText("Ask the wiki"));

    for (let i = 0; i < 8; i++) {
      await openAndAsk(user, `Question ${i}`);
      await screen.findByText(`Answer ${i}`);
    }

    const bodies = postedBodies(fetchMock);
    expect(bodies).toHaveLength(8);
    expect(bodies[0]).toMatchObject({ question: "Question 0", transcript: [] });
    // Second turn carries the first, with the slugs the answer landed on.
    expect(bodies[1].transcript).toEqual([
      { question: "Question 0", answer: "Answer 0", pageSlugs: [PAGE.slug] },
    ]);

    // Eight asks means seven settled turns by the last one — the oldest falls
    // out of the window.
    const last = bodies[7].transcript as { question: string }[];
    expect(last).toHaveLength(6);
    expect(last[0].question).toBe("Question 1");
    expect(last[5].question).toBe("Question 6");
  });

  it("keeps one conversation per project, and sends none of another project's turns", async () => {
    const user = userEvent.setup({ delay: null });
    const fetchMock = stubAsk();
    pathname.current = "/p/01M9AQ0000000000000000000A/wiki/coverage";
    const { rerender } = render(<AskOverlay />);
    await user.click(screen.getByLabelText("Ask the wiki"));
    await openAndAsk(user, "In the first project?");
    await screen.findByText("Repair rewrites the drifted symbol.");

    // The tab moves to another project: its Ask starts empty.
    pathname.current = "/p/01M9AQ0000000000000000000B/wiki/coverage";
    rerender(<AskOverlay />);
    expect(screen.queryByText("In the first project?")).toBeNull();
    await openAndAsk(user, "In the second?");
    await waitFor(() => expect(postedBodies(fetchMock)).toHaveLength(2));
    expect(postedBodies(fetchMock)[1]).toMatchObject({ question: "In the second?", transcript: [] });

    pathname.current = "/p/01M9AQ0000000000000000000A/wiki/coverage";
    rerender(<AskOverlay />);
    expect(await screen.findByText("In the first project?")).toBeInTheDocument();
    expect(screen.queryByText("In the second?")).toBeNull();
  });

  it("renders the answer and its validated page links", async () => {
    const user = userEvent.setup();
    stubAsk();
    render(<AskOverlay />);
    await user.click(screen.getByLabelText("Ask the wiki"));
    await openAndAsk(user, "How does repair interact with Lag?");

    expect(
      await screen.findByText("Repair rewrites the drifted symbol."),
    ).toBeInTheDocument();
    expect(screen.getByText("How does repair interact with Lag?")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: PAGE.title })).toHaveAttribute(
      "href",
      PAGE.url,
    );
  });

  it("badges an unverified quote and flags a degraded answer", async () => {
    const user = userEvent.setup();
    stubAsk(() => ({
      body: {
        ...answer({
          degraded: true,
          quotes: [
            { quote: "Verbatim prose.", page: PAGE, verified: true },
            { quote: "Paraphrased prose.", page: PAGE, verified: false },
          ],
        }),
        agent: { id: "claude", model: "sonnet" },
      },
    }));
    render(<AskOverlay />);
    await user.click(screen.getByLabelText("Ask the wiki"));
    await openAndAsk(user, "What is drift?");

    // Quotes are collapsed behind the sources row; the row itself already
    // carries the split ("1 verbatim · 1 unverified") before any click.
    const toggle = await screen.findByRole("button", { name: /sources/i });
    expect(toggle).toHaveTextContent("1 verbatim");
    expect(screen.queryByText("Paraphrased prose.", { exact: false })).not.toBeInTheDocument();
    await user.click(toggle);

    const unverified = await screen.findByText("unverified", { selector: "footer *" });
    expect(unverified).toBeInTheDocument();
    expect(unverified.closest("blockquote")).toHaveTextContent("Paraphrased prose.");
    expect(screen.getByText("verbatim").closest("blockquote")).toHaveTextContent(
      "Verbatim prose.",
    );
    expect(
      screen.getByText(/Answered without live retrieval/),
    ).toBeInTheDocument();
  });

  it("renders a failed turn from the route's error shape", async () => {
    const user = userEvent.setup();
    stubAsk(() => ({ body: { error: "No current project" }, status: 409 }));
    render(<AskOverlay />);
    await user.click(screen.getByLabelText("Ask the wiki"));
    await openAndAsk(user, "Why?");

    expect(await screen.findByText("No current project")).toBeInTheDocument();
    // The question stays on screen as the turn that failed…
    expect(screen.getByText("Why?", { selector: ":not(textarea)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send question" })).toHaveTextContent("Retry");
    // …and returns to the input, ready to re-send.
    await waitFor(() => {
      const input = screen.getByLabelText("Question");
      expect(input).not.toBeDisabled();
      expect(input).toHaveValue("Why?");
    });
  });

  /**
   * Ask's discoverability problem: the floating button alone is too
   * hidden a way in. It stays, but the chord and the open event both have to
   * raise the same panel — and neither may fire on `/wiki/ask`, where the page
   * itself owns the conversation.
   */
  describe("ways in", () => {
    it("opens on the Cmd/Ctrl-Shift-A chord", async () => {
      const user = userEvent.setup();
      render(<AskOverlay />);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");

      const dialog = await screen.findByRole("dialog", { name: "Ask the wiki" });
      expect(dialog).toBeInTheDocument();
      await waitFor(() => expect(screen.getByLabelText("Question")).toHaveFocus());
    });

    it("opens on the open-Ask event other chrome may fire", async () => {
      render(<AskOverlay />);

      act(() => {
        window.dispatchEvent(new Event(OPEN_ASK_EVENT));
      });

      expect(
        await screen.findByRole("dialog", { name: "Ask the wiki" }),
      ).toBeInTheDocument();
    });

    it("stays inert on /wiki/ask, where the page is the conversation", async () => {
      pathname.current = "/wiki/ask";
      const user = userEvent.setup();
      render(<AskOverlay />);

      await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
      act(() => {
        window.dispatchEvent(new Event(OPEN_ASK_EVENT));
      });

      // Two surfaces over one store would double-render the same transcript.
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Ask the wiki")).not.toBeInTheDocument();
    });

    it("keeps the floating button as the visible entry point, chord and all", () => {
      render(<AskOverlay />);

      const trigger = screen.getByLabelText("Ask the wiki");
      expect(trigger).toHaveAttribute("title", expect.stringContaining("⇧⌘A"));
    });
  });
});
