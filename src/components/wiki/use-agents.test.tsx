import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAgents } from "./use-agents";

afterEach(() => vi.unstubAllGlobals());

describe("fetchAgents", () => {
  it("requests a server rescan after credential mutations", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        agents: [
          {
            id: "deepseek",
            name: "DeepSeek API",
            transport: "api",
            binary: null,
            available: true,
            api: { credentialSource: "stored" },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const agents = await fetchAgents(true);

    // `rescan=1` is what makes the route re-probe instead of serving its memo.
    expect(fetchMock).toHaveBeenCalledWith("/api/agents?rescan=1", expect.anything());
    expect(agents[0]).toMatchObject({
      id: "deepseek",
      available: true,
      api: { credentialSource: "stored" },
    });
  });

  it("rejects a failed rescan in words that name detection", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "boom" }, { status: 500 })));

    await expect(fetchAgents(true)).rejects.toThrow("Agent detection failed (500)");
  });
});
