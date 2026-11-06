/**
 * The Refresh Areas preview's failures: a preview that cannot be named is the
 * operation's own refusal, answered with its words; anything else thrown is a
 * fault, whose message (paths, environment detail) stays server-side.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OperationError } from "@/lib/outcome";

const mocks = vi.hoisted(() => ({ getCurrentProject: vi.fn(), previewAreaRefresh: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: mocks.getCurrentProject,
}));
vi.mock("@/lib/wiki/consolidation/refresh-areas-service", () => ({
  previewAreaRefresh: mocks.previewAreaRefresh,
}));

const { POST } = await import("./route");

const preview = () =>
  POST(
    new Request("http://localhost/api/consolidate", {
      method: "POST",
      body: JSON.stringify({ op: "refresh-areas-preview", strategy: "assign" }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCurrentProject.mockResolvedValue({ path: "/repo", name: "repo", addedAt: "2026-01-01" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("POST /api/consolidate {op:refresh-areas-preview}", () => {
  it("answers the preview's refusal with its class and words", async () => {
    mocks.previewAreaRefresh.mockRejectedValue(
      new OperationError("conflict", "An Agent is required to name new Areas"),
    );
    const res = await preview();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "An Agent is required to name new Areas" });
  });

  it("answers an unexpected failure as a redacted 500, not a 409 carrying its message", async () => {
    mocks.previewAreaRefresh.mockRejectedValue(new Error("EACCES: /home/someone/.secret"));
    const res = await preview();

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("/home/someone");
  });
});
