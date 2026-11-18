import { afterEach, describe, expect, it, vi } from "vitest";
import { getJson, postJson } from "./action-result";
import { PROJECT_ID_HEADER, projectSegmentOfPath } from "./project-header";

const PROJECT = "01KVVYDKKCYH7BVQH2V7XA6S04";

describe("projectSegmentOfPath", () => {
  it("returns the project segment of a canonical reader path, as spelled", () => {
    expect(projectSegmentOfPath(`/p/${PROJECT}/wiki/plan`)).toBe(PROJECT);
    expect(projectSegmentOfPath(`/p/${PROJECT}/wiki`)).toBe(PROJECT);
    expect(projectSegmentOfPath("/p/not-an-id/wiki/x")).toBe("not-an-id");
  });

  it("returns null for every other path", () => {
    for (const path of ["/wiki/plan", "/", `/p/${PROJECT}`, `/p/${PROJECT}/wikis`, "/api/drift"]) {
      expect(projectSegmentOfPath(path)).toBeNull();
    }
  });
});

describe("the client transport", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Send one request from a tab at `pathname` and return the headers it carried. */
  async function headersSentFrom(pathname: string, send: () => Promise<unknown>) {
    const fetched = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response("{}"),
    );
    vi.stubGlobal("fetch", fetched);
    vi.stubGlobal("window", { location: { pathname } });
    await send();
    return new Headers(fetched.mock.calls[0]?.[1]?.headers);
  }

  it("names the project of the tab's URL on a read and on a write", async () => {
    const read = await headersSentFrom(`/p/${PROJECT}/wiki/drift`, () => getJson("/api/drift"));
    expect(read.get(PROJECT_ID_HEADER)).toBe(PROJECT);

    const write = await headersSentFrom(`/p/${PROJECT}/wiki/plan`, () =>
      postJson("/api/outline/cancel", {}),
    );
    expect(write.get(PROJECT_ID_HEADER)).toBe(PROJECT);
    expect(write.get("Content-Type")).toBe("application/json");
  });

  it("names no project from a legacy URL", async () => {
    const sent = await headersSentFrom("/wiki/drift", () => getJson("/api/drift"));
    expect(sent.has(PROJECT_ID_HEADER)).toBe(false);
  });
});
