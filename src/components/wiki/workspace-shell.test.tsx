import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";

let segment: string | null = null;
vi.mock("next/navigation", () => ({
  // A Workspace URL names no project, so the link layer leaves every href as it is.
  usePathname: () => "/w/w1",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSelectedLayoutSegment: () => segment,
}));

import { WorkspaceMissing, WorkspaceShell } from "./workspace-shell";

function renderShell() {
  render(
    <WorkspaceShell workspace={{ id: "w1", name: "Shop", gap: false }}>
      <p>screen</p>
    </WorkspaceShell>,
  );
  return screen.getByRole("navigation", { name: "Workspace sections" });
}

describe("WorkspaceShell", () => {
  it("navigates the Workspace's own screens, and reserves Ask without a dead item", () => {
    const nav = renderShell();
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Overview", "/w/w1"],
      ["Feature Map", "/w/w1/map"],
      ["Projects", "/w/w1/projects"],
      ["Settings", "/w/w1/settings"],
    ]);
    expect(screen.getByRole("link", { name: "All workspaces" })).toHaveAttribute("href", "/workspaces");
    expect(screen.getByText("screen")).toBeInTheDocument();
  });

  it.each([
    [null, "Overview"],
    ["map", "Feature Map"],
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
