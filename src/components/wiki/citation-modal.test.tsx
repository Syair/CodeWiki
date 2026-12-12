import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceWireResponse } from "@/lib/source/wire";
import { readSourceWindow } from "@/lib/source/source-client";
import { CitationModal } from "./citation-modal";

vi.mock("@/lib/source/source-client", () => ({ readSourceWindow: vi.fn() }));
vi.mock("./project-link", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const source: SourceWireResponse = {
  path: "reader.ts",
  ext: ".ts",
  symbol: "read",
  symbolLine: 9,
  startLine: 8,
  endLine: 9,
  totalLines: 18,
  body: "// start\nfunction read() {}",
  truncated: true,
  byteCapped: false,
  editorUri: "vscode://file/reader.ts:9",
  linesHtml: null,
  citedBy: [{ id: "ref", slug: "other", title: "Another reference" }],
};

const request = vi.mocked(readSourceWindow);
const modal = (path: string) => <CitationModal target={{ path }} fromSlug="here" onClose={vi.fn()} />;

afterEach(() => {
  request.mockReset();
});

describe("CitationModal", () => {
  it("keeps the dialog and its Close button in place as the Reference and its links change", async () => {
    request.mockResolvedValueOnce({ ok: true, data: source });
    const { rerender } = render(modal(source.path));
    const dialog = screen.getByRole("dialog");
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(await screen.findByText("function read() {}")).toBeInTheDocument();
    expect(screen.getByText("lines 8–9 of 18 (truncated)")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open in editor" })).toHaveAttribute("href", source.editorUri);
    expect(screen.getByRole("button", { name: "Another reference" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Source code" })).toHaveAttribute("tabindex", "0");

    close.focus();
    request.mockResolvedValueOnce({ ok: false, error: "No such file" });
    rerender(modal("gone.ts"));
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(close).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("Loading source");
    expect(screen.queryByText("function read() {}")).toBeNull();
    expect(screen.queryByText("Another reference")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open in editor" })).toBeNull();
    expect(await screen.findByRole("alert")).toHaveTextContent("No such file");
    expect(close).toHaveFocus();
  });

  it("ignores a late response from a previous Reference", async () => {
    let resolve!: (value: Awaited<ReturnType<typeof readSourceWindow>>) => void;
    request.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    request.mockResolvedValueOnce({ ok: true, data: { ...source, path: "new.ts", body: "latest", citedBy: [] } });
    const { rerender } = render(modal("old.ts"));
    rerender(modal("new.ts"));
    await screen.findByText("latest");
    await act(async () => resolve({ ok: true, data: source }));
    expect(screen.getByText("latest")).toBeInTheDocument();
    expect(screen.queryByText("Another reference")).toBeNull();
  });
});
