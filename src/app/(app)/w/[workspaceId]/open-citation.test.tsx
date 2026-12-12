import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ask from "./ask/open/page";
import impact from "./impact/open/page";
import search from "./search/open/page";

const controls = vi.hoisted(() => ({
  entry: vi.fn(), resolve: vi.fn(), refusal: vi.fn(), destination: vi.fn(),
}));
vi.mock("./scope", () => ({ workspaceEntry: controls.entry }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error("redirect " + url); } }));
vi.mock("@/lib/wiki/ask/workspace-ask-members", () => ({
  resolveWorkspaceAskCitation: controls.resolve,
  workspaceCheckoutRefusal: controls.refusal,
}));
vi.mock("@/lib/wiki/workspace/workspace-search", () => ({ searchDestination: controls.destination }));

const fields = { m: "member", p: "project", to: "/p/project/wiki/page", c: "token", q: "  ice cream  " };
const input = (values: Record<string, string> = fields) => ({
  params: Promise.resolve({ workspaceId: "team" }), searchParams: Promise.resolve(values),
});

beforeEach(() => {
  vi.resetAllMocks();
  controls.entry.mockResolvedValue({ entry: { id: "team", workspace: { id: "team" } } });
  controls.resolve.mockResolvedValue({ kind: "open", url: "/checked-citation" });
  controls.refusal.mockResolvedValue(null);
  controls.destination.mockReturnValue("/checked-hit");
});

describe.each([
  ["ask", ask, "Back to Ask", "This cited Page is not opened"],
  ["impact", impact, "Back to Impact", "This linked Feature or Page is not opened"],
] as const)("%s opens a Workspace citation", (section, open, label, title) => {
  it("opens only the checked address and retains its own way back on a refusal", async () => {
    await expect(open(input())).rejects.toThrow("redirect /checked-citation");
    expect(controls.resolve).toHaveBeenCalledWith("team", {
      memberId: fields.m, projectId: fields.p, url: fields.to, checkout: fields.c,
    });
    controls.resolve.mockResolvedValue({ kind: "refused", reason: "Checkout moved." });
    render(await open(input()));
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByText("Checkout moved.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", "/w/team/" + section);
  });

  it("preserves missing Workspace, missing checkout and unreadable Workspace failures", async () => {
    controls.entry.mockResolvedValueOnce({ entry: null });
    expect(await open(input())).toBeNull();
    const view = render(await open(input({ ...fields, c: "" })));
    expect(screen.getByText(/no cited Page/)).toBeInTheDocument();
    controls.entry.mockResolvedValueOnce({ entry: { id: "team", workspace: null } });
    view.rerender(await open(input()));
    expect(screen.getByText(/save location cannot be read/)).toBeInTheDocument();
    expect(controls.resolve).not.toHaveBeenCalled();
  });
});

it("keeps Search's broader destinations, live checkout check and return query", async () => {
  await expect(search(input())).rejects.toThrow("redirect /checked-hit");
  expect(controls.destination).toHaveBeenCalledWith("team", expect.objectContaining({ checkout: fields.c }), "ice cream");
  controls.refusal.mockResolvedValue({ kind: "refused", reason: "Checkout moved." });
  render(await search(input()));
  expect(screen.getByRole("link", { name: "Search again" })).toHaveAttribute("href", "/w/team/search?q=ice+cream");
  expect(controls.resolve).not.toHaveBeenCalled();
});
