import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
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
