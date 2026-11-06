import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  NO_AGENT_MESSAGE,
  readAgentChoice,
  useAgentSettings,
  useAgents,
} from "./use-agents";

afterEach(() => vi.unstubAllGlobals());

const deepseek = (available: boolean) => ({
  id: "deepseek",
  name: "DeepSeek API",
  transport: "api",
  binary: null,
  available,
  path: null,
  version: null,
  api: { credentialSource: available ? "stored" : null },
});

describe("NO_AGENT_MESSAGE", () => {
  it("names every way to get an Agent, API Agents included", () => {
    expect(NO_AGENT_MESSAGE).toBe(
      "No Agent available: install claude or codex on PATH, or save a DeepSeek API key in Model setup (or set DEEPSEEK_API_KEY).",
    );
  });
});

describe("readAgentChoice", () => {
  it("answers the profile's selection when an Agent can run", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ agents: [deepseek(true)] })));

    await expect(readAgentChoice("generation")).resolves.toMatchObject({
      ok: true,
      selection: { agentId: "deepseek" },
    });
  });

  it("says no Agent is available when detection found none that can run", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ agents: [deepseek(false)] })));

    await expect(readAgentChoice()).resolves.toEqual({ ok: false, reason: NO_AGENT_MESSAGE });
  });

  it("names a failed detection request, keeping the server's message when it sent one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
    await expect(readAgentChoice()).resolves.toEqual({
      ok: false,
      reason: "Agent detection failed (500)",
    });

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "boom" }, { status: 500 })));
    await expect(readAgentChoice()).resolves.toEqual({ ok: false, reason: "boom" });
  });
});

describe("useAgents", () => {
  it("reports a failed detection as the reason nothing can run", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));

    const { result } = renderHook(() => useAgents());

    await waitFor(() => expect(result.current.agents).toEqual([]));
    expect(result.current.canRun).toBe(false);
    expect(result.current.unavailableReason).toBe("Agent detection failed (503)");
  });
});

describe("useAgentSettings", () => {
  it("requests a server rescan and adopts what it finds", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      Response.json({ agents: [deepseek(String(input).endsWith("rescan=1"))] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useAgentSettings());
    await waitFor(() => expect(result.current.agents).not.toBeNull());

    let failure: string | null = "unset";
    await act(async () => {
      failure = await result.current.refreshAgents();
    });

    // `rescan=1` is what makes the route re-probe instead of serving its memo.
    expect(fetchMock).toHaveBeenCalledWith("/api/agents?rescan=1", expect.anything());
    expect(failure).toBeNull();
    expect(result.current.agents?.[0]).toMatchObject({ id: "deepseek", available: true });
  });

  it("answers a failed rescan in words that name detection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith("rescan=1")
          ? new Response(null, { status: 500 })
          : Response.json({ agents: [] }),
      ),
    );
    const { result } = renderHook(() => useAgentSettings());
    await waitFor(() => expect(result.current.agents).not.toBeNull());

    let failure: string | null = null;
    await act(async () => {
      failure = await result.current.refreshAgents();
    });

    expect(failure).toBe("Agent detection failed (500)");
    expect(result.current.loadError).toBe("Agent detection failed (500)");
  });
});
