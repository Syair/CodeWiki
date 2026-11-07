import { afterEach, describe, expect, it, vi } from "vitest";
import { genRunClient } from "./gen-run-client";

afterEach(() => vi.unstubAllGlobals());

describe("generation request encoding", () => {
  it.each([
    {
      name: "explicit model and effort",
      agent: { agentId: "claude", model: "sonnet", effort: "medium" },
      fields: { agentId: "claude", model: "sonnet", effort: "medium" },
    },
    {
      name: "provider defaults",
      agent: { agentId: "claude", model: "", effort: "" },
      fields: { agentId: "claude" },
    },
    {
      name: "an explicitly empty required Agent id",
      agent: { agentId: "", model: "", effort: "" },
      fields: { agentId: "" },
    },
  ])("encodes $name inside the run client", async ({ agent, fields }) => {
    const snapshot = { id: "run-1", phase: "running" };
    const fetchMock = vi.fn(async () => Response.json(snapshot, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    const request = {
      agent,
      topic: "Repair the Page format",
      overwriteSlug: "example",
      reformat: true,
      parent: null,
    };
    const result = await genRunClient.start(request);

    expect(result).toEqual({ ok: true, data: snapshot });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/generate/run", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: request.topic,
        overwriteSlug: request.overwriteSlug,
        reformat: true,
        parent: null,
        ...fields,
      }),
    });
  });
});
