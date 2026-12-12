import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  packSearchIndex,
  type SearchEntry,
} from "@/lib/wiki/search/search-payload";
import { CommandPalette } from "./command-palette";

/**
 * The palette is search, plus the small set of Commands that would otherwise
 * have no keyboard route into them. Ask was the first: it is chartered as a
 * first-class surface, and it was reachable only from a floating
 * button in the corner of the reader.
 *
 * These cases are about the Command half. Ranking and prose search are the
 * search half's business and are covered where that logic lives.
 */

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));

const ENTRIES: SearchEntry[] = [
  { kind: "page", id: "p-auth", slug: "auth-flow", title: "Auth flow", type: "flow" },
];

beforeEach(() => {
  router.push.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("/api/search-index")) {
        return Response.json({ index: packSearchIndex(ENTRIES) });
      }
      // Prose search: nothing, so the rows under test are the Commands and
      // the one page above.
      return Response.json({ hits: [] });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Open the palette with its own chord, the way a reader does. */
async function openPalette(user: ReturnType<typeof userEvent.setup>) {
  render(<CommandPalette />);
  await user.keyboard("{Control>}k{/Control}");
  await waitFor(() =>
    expect(screen.getByLabelText("Search or run a command")).toBeInTheDocument(),
  );
}

describe("CommandPalette commands", () => {
  it("leaves composing Enter to the input method", async () => {
    const user = userEvent.setup();
    await openPalette(user);
    const input = screen.getByLabelText("Search or run a command");
    await user.type(input, "auth");
    await screen.findByText("Auth flow");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(router.push).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(router.push).toHaveBeenCalledTimes(1);
  });

  it("keeps input received as soon as the dialog focuses and starts the next open clean", async () => {
    const user = userEvent.setup();
    // Focus is the earliest instant a keystroke can reach the field. A user
    // event awaited after open would hide a reset in the next effect.
    const typeOnFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLInputElement) {
        fireEvent.input(event.target, { target: { value: "auth" } });
      }
    };
    document.addEventListener("focusin", typeOnFocus);
    try {
      await openPalette(user);
    } finally {
      document.removeEventListener("focusin", typeOnFocus);
    }
    expect(screen.getByLabelText("Search or run a command")).toHaveValue("auth");
    expect(await screen.findByRole("button", { name: /Auth flow/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "State charts" }));
    await user.keyboard("{Escape}");
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.getByLabelText("Search or run a command")).toHaveValue("");
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByRole("button", { name: /Auth flow/ })).toBeInTheDocument();
  });

  it("offers Ask with no query typed, and documents its chord", async () => {
    const user = userEvent.setup();
    await openPalette(user);

    const ask = await screen.findByRole("button", { name: /Ask the wiki/ });
    // The palette is where the shortcut is written down.
    expect(ask).toHaveTextContent("⇧⌘A");
    // Commands lead, so they never move as a query narrows.
    expect(screen.getByText("Commands")).toBeInTheDocument();
  });

  it("finds Ask by a word it is not titled with", async () => {
    const user = userEvent.setup();
    await openPalette(user);

    await user.type(screen.getByLabelText("Search or run a command"), "question");

    expect(
      await screen.findByRole("button", { name: /Ask the wiki/ }),
    ).toBeInTheDocument();
  });

  it("navigates to the Ask route and closes, like every other row", async () => {
    const user = userEvent.setup();
    await openPalette(user);

    await user.click(await screen.findByRole("button", { name: /Ask the wiki/ }));

    expect(router.push).toHaveBeenCalledWith("/wiki/ask");
    await waitFor(() =>
      expect(screen.queryByLabelText("Search or run a command")).not.toBeInTheDocument(),
    );
  });

  it("drops the command when the query cannot match it", async () => {
    const user = userEvent.setup();
    await openPalette(user);

    await user.type(screen.getByLabelText("Search or run a command"), "auth");

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Auth flow/ })).toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: /Ask the wiki/ })).not.toBeInTheDocument();
  });
});

describe("Partial search results", () => {
  const match = { id: null, slug: "tokens", pageTitle: "Tokens", heading: null, passage: "Under rotation", missing: [] };

  it("ignores a failed search that resolves after its query has been superseded", async () => {
    let release: (() => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      if (input.startsWith("/api/search-index")) return Response.json({ index: packSearchIndex(ENTRIES) });
      if (input.startsWith("/api/search-map")) return Response.json({ features: [], charts: [] });
      if (input.includes("first")) {
        return new Promise<Response>(resolve => { release = () => resolve(new Response(null, { status: 503 })); });
      }
      return Response.json({ hits: [match] });
    }));
    const user = userEvent.setup();
    await openPalette(user);
    const input = screen.getByLabelText("Search or run a command");
    await user.type(input, "first");
    await waitFor(() => expect(release).toBeDefined());
    await user.clear(input);
    await user.type(input, "rotation");
    expect(await screen.findByRole("button", { name: /Tokens/ })).toBeVisible();
    release!();
    await user.click(input);
    expect(screen.getByRole("button", { name: /Tokens/ })).toBeVisible();
    expect(screen.queryByText(/unavailable/)).toBeNull();
  });

  it("retries just the failed body search without claiming there are no matches", async () => {
    let bodies = 0;
    const fetcher = vi.fn(async (input: string) => {
      if (input.startsWith("/api/search-index")) return Response.json({ index: packSearchIndex(ENTRIES) });
      if (input.startsWith("/api/search-map")) return Response.json({ features: [], charts: [] });
      return ++bodies === 1 ? new Response(null, { status: 503 }) : Response.json({ hits: [match] });
    });
    vi.stubGlobal("fetch", fetcher);
    const user = userEvent.setup();
    await openPalette(user);
    await user.type(screen.getByLabelText("Search or run a command"), "rotation");
    const retry = await screen.findByRole("button", { name: "Retry Page text" });
    expect(screen.queryByText(/No matches/)).toBeNull();
    await user.click(retry);
    expect(await screen.findByRole("button", { name: /Tokens/ })).toBeVisible();
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("keeps prose hits when the Page index fails, then recovers the index", async () => {
    let failed = true;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      if (input.startsWith("/api/search-index")) {
        return failed ? new Response(null, { status: 500 }) : Response.json({ index: packSearchIndex(ENTRIES) });
      }
      if (input.startsWith("/api/search-map")) return Response.json({ features: [], charts: [] });
      return Response.json({ hits: [match] });
    }));
    const user = userEvent.setup();
    await openPalette(user);
    await user.click(screen.getByRole("button", { name: "Pages" }));
    const retry = await screen.findByRole("button", { name: "Retry Page index" });
    expect(screen.queryByText("No pages yet.")).toBeNull();
    await user.type(screen.getByLabelText("Search or run a command"), "rotation");
    expect(await screen.findByRole("button", { name: /Tokens/ })).toBeVisible();
    failed = false;
    await user.click(retry);
    await user.clear(screen.getByLabelText("Search or run a command"));
    expect(await screen.findByRole("button", { name: /Auth flow/ })).toBeVisible();
  });
});

describe("CommandPalette index bounds", () => {
  /** Serve an index the route marked truncated or complete. */
  function serveIndex(truncated: boolean) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith("/api/search-index")) {
          return Response.json({ index: packSearchIndex(ENTRIES), truncated });
        }
        return Response.json({ hits: [] });
      }),
    );
  }

  it("says so when the route shed part of the index", async () => {
    serveIndex(true);
    const user = userEvent.setup();
    await openPalette(user);

    expect(await screen.findByText(/index was truncated/i)).toBeInTheDocument();
  });

  it("says nothing about bounds for a complete index", async () => {
    serveIndex(false);
    const user = userEvent.setup();
    await openPalette(user);

    await screen.findByRole("button", { name: /Auth flow/ });
    expect(screen.queryByText(/index was truncated/i)).not.toBeInTheDocument();
  });
});

describe("CommandPalette Features and State charts", () => {
  const FEATURE_ID = "01KVVYDKKCYH7BVQH2V7XA6S06";
  const OWNER_ID = "01KVVYDKKCYH7BVQH2V7XA6S05";
  const CHART_URL = `/wiki/sign-in--${OWNER_ID}/chart/sign-in`;
  const MAP_INDEX = {
    features: [
      {
        featureId: FEATURE_ID,
        name: "Sign in to the app",
        url: `/wiki/features/sign-in-to-the-app--${FEATURE_ID}`,
        parts: [
          { field: "title", text: "Sign in to the app", target: null },
          { field: "primary", text: "Reach the dashboard with an account.", target: null },
        ],
      },
    ],
    charts: [
      {
        ownerPageId: OWNER_ID,
        ownerTitle: "Auth flow",
        chartId: "sign-in",
        task: "Sign in with a password",
        parts: [
          { field: "title", text: "Sign in with a password", target: { focus: null, url: CHART_URL } },
          {
            field: "primary",
            text: "Submits the form",
            target: {
              focus: { kind: "transition", id: "submit" },
              url: `${CHART_URL}?transition=submit`,
            },
          },
        ],
      },
    ],
  };

  /** Serve the Page index and, when given, a Feature map index beside it. */
  function serve(mapIndex: unknown) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith("/api/search-index")) {
          return Response.json({ index: packSearchIndex(ENTRIES) });
        }
        if (url.startsWith("/api/search-map")) {
          return mapIndex === null
            ? Response.json({ error: "boom" }, { status: 500 })
            : Response.json(mapIndex);
        }
        return Response.json({ hits: [] });
      }),
    );
  }

  const type = (user: ReturnType<typeof userEvent.setup>, text: string) =>
    user.type(screen.getByLabelText("Search or run a command"), text);
  const groups = () =>
    ["Commands", "Results", "Pages"].filter((label) =>
      screen.queryAllByText(label).some((el) => el.tagName === "P"),
    );
  const rows = () =>
    screen
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("data-hit-field"))
      .map((button) => button.textContent ?? "");

  it("reports incomplete map coverage by kind without hiding other chart matches", async () => {
    serve({ features: [], charts: MAP_INDEX.charts, unreadableMap: true, skippedChartPages: 2 });
    const user = userEvent.setup();
    await openPalette(user);
    await type(user, "sign");
    expect(await screen.findByRole("button", { name: /Sign in with a password/ })).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry Feature map" })).toBeEnabled();
    expect(screen.getByText(/State chart search skipped 2 Pages/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Features" }));
    expect(screen.queryByText(/State chart search skipped/)).toBeNull();
    expect(screen.queryByText(/No matches/)).toBeNull();
    serve(MAP_INDEX);
    await user.click(screen.getByRole("button", { name: "Retry Feature map" }));
    expect(await screen.findByRole("button", { name: /Sign in to the app/ })).toBeVisible();
  });

  it("lists a Feature and a State chart in the one list of results, each with its kind", async () => {
    serve(MAP_INDEX);
    const user = userEvent.setup();
    await openPalette(user);
    await type(user, "sign");

    const feature = await screen.findByRole("button", { name: /Sign in to the app/ });
    expect(feature).toHaveTextContent("Feature");
    expect(feature).toHaveTextContent("Reach the dashboard with an account.");
    expect(screen.getByRole("button", { name: /Sign in with a password/ })).toHaveTextContent(
      "State chart",
    );
    // One list, whatever the kinds in it.
    expect(groups()).toEqual(["Results"]);
  });

  it("ranks Features and Pages in one list by one rule", async () => {
    serve({
      ...MAP_INDEX,
      features: [
        {
          ...MAP_INDEX.features[0],
          name: "Auth for visitors",
          parts: [{ field: "title", text: "Auth for visitors", target: null }],
        },
      ],
    });
    const user = userEvent.setup();
    await openPalette(user);
    await type(user, "auth");

    await screen.findByRole("button", { name: /Auth for visitors/ });
    // Both hold the term in their title and nothing else tells them apart, so
    // their identities decide, the same way every time.
    expect(rows().map((row) => row.slice(0, 17))).toEqual(["Auth for visitors", "Auth flowFlow"]);
    expect(groups()).toEqual(["Results"]);

    // A full title puts its result first.
    await user.clear(screen.getByLabelText("Search or run a command"));
    await type(user, "auth flow");
    await waitFor(() => expect(rows()[0]).toContain("Auth flow"));
  });

  it("opens the Feature", async () => {
    serve(MAP_INDEX);
    const user = userEvent.setup();
    await openPalette(user);
    await type(user, "dashboard");

    await user.click(await screen.findByRole("button", { name: /Sign in to the app/ }));
    expect(router.push).toHaveBeenCalledWith(`/wiki/features/sign-in-to-the-app--${FEATURE_ID}`);
  });

  it("opens the State chart at the transition whose event matched", async () => {
    serve(MAP_INDEX);
    const user = userEvent.setup();
    await openPalette(user);
    await type(user, "submits the form");

    const chart = await screen.findByRole("button", { name: /Sign in with a password/ });
    expect(chart).toHaveTextContent("transition submit");
    await user.click(chart);
    expect(router.push).toHaveBeenCalledWith(`${CHART_URL}?transition=submit`);
  });

  it("narrows the list to one kind", async () => {
    serve(MAP_INDEX);
    const user = userEvent.setup();
    await openPalette(user);
    expect(screen.getByRole("dialog", { name: "Search the wiki" }))
      .toHaveAccessibleDescription("Find Pages, Features and State charts in this project. Filter the results by type.");
    await type(user, "sign");
    await screen.findByRole("button", { name: /Sign in to the app/ });

    await user.click(screen.getByRole("button", { name: "State charts" }));
    expect(screen.getByRole("button", { name: "State charts" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: /Sign in to the app/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Sign in with a password/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Features" }));
    expect(screen.getByRole("button", { name: /Sign in to the app/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign in with a password/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Pages" }));
    expect(screen.queryByRole("button", { name: /Sign in to the app/ })).not.toBeInTheDocument();
    // Commands are not a kind of result.
    expect(screen.queryByRole("button", { name: /Ask the wiki/ })).not.toBeInTheDocument();
  });

  it("leaves Page search as it was when the Feature map index cannot be loaded", async () => {
    serve(null);
    const user = userEvent.setup();
    await openPalette(user);
    await type(user, "auth");

    expect(await screen.findByRole("button", { name: /Auth flow/ })).toBeInTheDocument();
    expect(groups()).toEqual(["Results"]);
    const retry = await screen.findByRole("button", { name: "Retry Feature map" });
    await user.click(screen.getByRole("button", { name: "Features" }));
    expect(screen.queryByText(/No matches/)).toBeNull();
    serve(MAP_INDEX);
    await user.click(retry);
    await user.clear(screen.getByLabelText("Search or run a command"));
    await type(user, "sign");
    expect(await screen.findByRole("button", { name: /Sign in to the app/ })).toBeVisible();
  });

  it("lists no Feature with no query typed", async () => {
    serve(MAP_INDEX);
    const user = userEvent.setup();
    await openPalette(user);

    await screen.findByRole("button", { name: /Auth flow/ });
    expect(screen.queryByRole("button", { name: /Sign in to the app/ })).not.toBeInTheDocument();
  });
});
