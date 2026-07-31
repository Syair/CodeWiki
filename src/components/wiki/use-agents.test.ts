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

    expect(fetchMock).toHaveBeenCalledWith("/api/agents?rescan=1", {
      cache: "no-store",
    });
    expect(agents[0]).toMatchObject({
      id: "deepseek",
      available: true,
      api: { credentialSource: "stored" },
    });
  });
});
