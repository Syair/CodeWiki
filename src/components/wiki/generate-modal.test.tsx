import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The New page dialog against the real generation hook and transport
 * (COD-195). The app layout mounts this dialog closed on every full page load.
 * An effect used to cancel the project's generation run whenever it sat
 * closed, so each load sent `DELETE /api/generate/run`: that aborted whatever
 * the project was generating (a rebuild started from the reader, say), and with
 * no run the empty answer read as a lost run, so the dialog opened onto
 * "Generation failed". `regenerate-modal-run.test.tsx` pins the same rule for
 * the reader's dialog.
 *
 * Only `fetch` is stubbed, so the test sees exactly the requests a browser
 * would send.
 */

const requests: { method: string; url: string }[] = [];

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      requests.push({ method: init?.method ?? "GET", url });
      if (url.startsWith("/api/agents")) {
        return Response.json({
          agents: [
            {
              id: "codex",
              name: "Codex",
              transport: "cli",
              binary: "codex",
              available: true,
            },
          ],
        });
      }
      if (url === "/api/generate/run") return Response.json({ run: null });
      return new Response(null, { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

vi.mock("next/navigation", () => ({
  usePathname: () => "/wiki",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import { GenerateModal } from "./generate-modal";

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
};

const cancels = () =>
  requests.filter((r) => r.method === "DELETE" && r.url === "/api/generate/run");

describe("GenerateModal and the project's generation run", () => {
  it("never cancels the project's run while it sits closed", async () => {
    const { rerender } = render(<GenerateModal open={false} onClose={() => {}} />);
    await flush();
    rerender(<GenerateModal open={false} onClose={() => {}} />);
    await flush();

    expect(cancels()).toEqual([]);
  });

  it("opens onto its form, not onto a lost run", async () => {
    const { rerender } = render(<GenerateModal open={false} onClose={() => {}} />);
    await flush();
    rerender(<GenerateModal open onClose={() => {}} />);
    await flush();

    expect(screen.getByRole("button", { name: /Generate/ })).toBeInTheDocument();
    expect(screen.queryByText("Generation failed.")).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it("leaves the run alone when the dialog closes", async () => {
    const { rerender } = render(<GenerateModal open onClose={() => {}} />);
    await flush();
    rerender(<GenerateModal open={false} onClose={() => {}} />);
    await flush();

    expect(cancels()).toEqual([]);
  });
});
