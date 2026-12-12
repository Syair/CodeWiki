import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Project, Registry } from "@/lib/projects/registry";

let pathname = "/wiki";
vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import { ProjectSwitcher } from "./project-switcher";

const REGISTRY: Registry & { projects: (Project & { projectId: string | null })[] } = {
  projects: [
    { path: "/repo/alpha", name: "Alpha", addedAt: "2026-07-01T00:00:00.000Z", projectId: null },
  ],
  currentPath: "/repo/alpha",
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(REGISTRY), { status: 200 })),
  );
});

afterEach(() => {
  pathname = "/wiki";
  vi.unstubAllGlobals();
});

/** Open the popover, then the "Add project" form inside it. */
async function openAddForm(user: ReturnType<typeof userEvent.setup>) {
  render(<ProjectSwitcher initial={REGISTRY} />);
  await user.click(screen.getByRole("button", { name: /switch project/i }));
  await user.click(screen.getByRole("button", { name: /add project/i }));
}

/**
 * These fields take absolute filesystem paths and used to be identified by
 * placeholder alone (AUD-016): no label, no name, no autocomplete contract, and
 * validation errors floating free of the input they were about. A placeholder is
 * not an accessible name, and it is gone the moment anything is typed — which is
 * when the second of two path fields most needs identifying.
 */
describe("ProjectSwitcher path fields", () => {
  it("names both add-project fields, independently of the placeholder", async () => {
    const user = userEvent.setup();
    await openAddForm(user);

    const path = screen.getByLabelText(/codebase path/i);
    const output = screen.getByLabelText(/^Wiki output location \(optional\)$/);

    // Still identifiable once the placeholder is gone.
    await user.type(path, "/repo/beta");
    expect(screen.getByLabelText(/codebase path/i)).toHaveValue("/repo/beta");
    expect(output).toHaveValue("");
  });

  it("gives each field a submitted name", async () => {
    // Without these, the two inputs are indistinguishable to anything reading
    // the form — a browser autofill heuristic, a password manager, or a test.
    const user = userEvent.setup();
    await openAddForm(user);

    expect(screen.getByLabelText(/codebase path/i)).toHaveAttribute(
      "name",
      "projectPath",
    );
    expect(screen.getByLabelText(/^Wiki output location \(optional\)$/)).toHaveAttribute(
      "name",
      "outputPath",
    );
  });

  it("declines autofill and text correction on a path", async () => {
    // A saved address or a capitalised first letter in a filesystem path is
    // never what the user meant.
    const user = userEvent.setup();
    await openAddForm(user);

    for (const field of [/codebase path/i, /^Wiki output location \(optional\)$/]) {
      const input = screen.getByLabelText(field);
      expect(input).toHaveAttribute("autocomplete", "off");
      expect(input).toHaveAttribute("spellcheck", "false");
    }
  });

  it("binds a rejected path to the field it was rejected for", async () => {
    // The registry refuses a relative path, a collision with another project, a
    // non-empty destination. Each is a message the user has to read, and it used
    // to be a loose paragraph with no relationship to the input.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(JSON.stringify({ error: "Output path must be absolute: wiki" }), {
            status: 400,
          });
        }
        return new Response(JSON.stringify(REGISTRY), { status: 200 });
      }),
    );
    const user = userEvent.setup();
    await openAddForm(user);
    await user.type(screen.getByLabelText(/codebase path/i), "/repo/beta");

    await user.click(screen.getByRole("button", { name: /add & switch/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/must be absolute/i);
    await waitFor(() => {
      const path = screen.getByLabelText(/codebase path/i);
      expect(path).toHaveAttribute("aria-invalid", "true");
      expect(path.getAttribute("aria-describedby")).toBe(alert.id);
    });
  });
});

/**
 * A Workspace groups registered projects, so its entry sits with the project
 * list rather than in one project's wiki sidebar (COD-272).
 */
describe("ProjectSwitcher Workspace entry", () => {
  it("opens the Workspace page from the panel and closes the panel", async () => {
    const user = userEvent.setup();
    render(<ProjectSwitcher initial={REGISTRY} />);
    await user.click(screen.getByRole("button", { name: /switch project/i }));

    const entry = screen.getByRole("link", { name: "Workspace" });
    expect(entry).toHaveAttribute("href", "/workspaces");

    await user.click(entry);
    expect(screen.queryByRole("link", { name: "Workspace" })).not.toBeInTheDocument();
  });

  it("is offered with no project registered", async () => {
    const empty = { projects: [], currentPath: null };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(empty), { status: 200 })),
    );
    const user = userEvent.setup();
    render(<ProjectSwitcher initial={empty} />);
    await user.click(screen.getByRole("button", { name: /switch project/i }));

    expect(screen.getByRole("link", { name: "Workspace" })).toHaveAttribute(
      "href",
      "/workspaces",
    );
  });
});

/** A reader tab shows its project, so removing that one opens the default project in its place. */
describe("ProjectSwitcher removal on a reader route", () => {
  it("leaves for the default project when the project the tab shows is removed", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const user = userEvent.setup();
    render(<ProjectSwitcher initial={REGISTRY} />);
    await user.click(screen.getByRole("button", { name: /switch project/i }));
    // The output editor is still the reader's to offer.
    expect(screen.getByRole("button", { name: "Edit wiki output location for Alpha" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove Alpha" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });
});

const id = `01M7E2E${"0".repeat(18)}A`;
const bound = {
  currentPath: "/repo/other",
  projects: [
    { ...REGISTRY.projects[0]!, projectId: id, projectIdOpens: { kind: "self" as const } },
    { ...REGISTRY.projects[0]!, name: "Beta", path: "/repo/beta", projectId: id,
      projectIdOpens: { kind: "elsewhere" as const, path: "/repo/alpha" } },
    { ...REGISTRY.projects[0]!, name: "Other", path: "/repo/other" },
  ],
};

describe("changing the checkout for a shared Project id", () => {
  function show(failure = false) {
    pathname = `/p/${id}/wiki/features`;
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const requests = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        expect(url).toBe("/api/projects/binding");
        return failure ? Response.json({ error: "The checkout choice changed." }, { status: 409 }) : Response.json({});
      }
      return Response.json(bound);
    });
    vi.stubGlobal("fetch", requests);
    render(<ProjectSwitcher initial={bound} />);
    return { assign, mutations: () => requests.mock.calls.filter(([, init]) => init?.method === "POST") };
  }

  it("explains a conflicting checkout before any mutation, and opening a canonical project leaves the default alone", async () => {
    const user = userEvent.setup();
    const { assign, mutations } = show();
    await user.click(screen.getByRole("button", { name: /Current project: Alpha/ }));
    const other = screen.getByText("Beta").closest("li")!;
    expect(within(other).getByText("/repo/alpha")).toBeVisible();
    await user.click(screen.getByText("Beta"));
    expect(assign).not.toHaveBeenCalled();
    expect(mutations()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Set Beta as default" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Alpha.*Open/ }));
    expect(assign).toHaveBeenCalledWith(`/p/${id}/wiki/features`);
    expect(mutations()).toHaveLength(0);
  });

  it("sets a default without navigating or rebinding a link", async () => {
    const user = userEvent.setup();
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    pathname = `/p/${id}/wiki/features`;
    const requests = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => Response.json(bound));
    vi.stubGlobal("fetch", requests);
    render(<ProjectSwitcher initial={bound} />);
    await user.click(screen.getByRole("button", { name: /switch project/i }));
    await user.click(screen.getByRole("button", { name: "Set Alpha as default" }));
    expect(requests.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url))
      .toEqual(["/api/projects/current"]);
    expect(assign).not.toHaveBeenCalled();
  });

  it("names the bound checkout and confirms a new one without changing the default", async () => {
    const user = userEvent.setup();
    const { assign, mutations } = show();
    await user.click(screen.getByRole("button", { name: /Current project: Alpha/ }));
    const change = screen.getByRole("button", { name: "Change checkout for links" });
    await user.click(change);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("/repo/alpha")).toBeVisible();
    expect(dialog.queryByRole("radio", { name: /Other/ })).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Use this checkout" })).toBeDisabled();
    await user.click(dialog.getByRole("radio", { name: /Beta/ }));
    await user.keyboard("{Escape}");
    expect(mutations()).toEqual([]);
    expect(change).toHaveFocus();
    await user.click(change);
    const reopened = within(screen.getByRole("dialog"));
    await user.click(reopened.getByRole("radio", { name: /Beta/ }));
    await user.click(reopened.getByRole("button", { name: "Use this checkout" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(`/p/${id}/wiki/features`));
    expect(mutations()).toHaveLength(1);
    expect(JSON.parse(String(mutations()[0]![1]!.body))).toEqual({
      projectId: id, path: "/repo/beta", expectedPath: "/repo/alpha",
    });
  });

  it("reports a changed choice without opening another checkout", async () => {
    const user = userEvent.setup();
    const { assign } = show(true);
    await user.click(screen.getByRole("button", { name: /switch project/i }));
    await user.click(screen.getByRole("button", { name: "Change checkout for links" }));
    await user.click(screen.getByRole("radio", { name: /Beta/ }));
    await user.click(screen.getByRole("button", { name: "Use this checkout" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/checkout choice changed/);
    expect(assign).not.toHaveBeenCalled();
  });
});
