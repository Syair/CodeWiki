import { afterEach, describe, expect, it, vi } from "vitest";
import { askFollowUp, requestExplanation } from "./review-client";

afterEach(() => vi.unstubAllGlobals());

describe("Review request encoding", () => {
  it.each([
    {
      name: "explicit model and effort",
      agent: { agentId: "deepseek", model: "flash", effort: "high" },
      fields: { agentId: "deepseek", model: "flash", effort: "high" },
    },
    {
      name: "provider defaults",
      agent: { agentId: "deepseek", model: "", effort: "" },
      fields: { agentId: "deepseek" },
    },
    {
      name: "the default Agent",
      agent: { agentId: "", model: "", effort: "" },
      fields: {},
    },
  ])("encodes $name for explanation and follow-up calls", async ({ agent, fields }) => {
    const response = { status: "failed", message: "Test response" };
    const fetchMock = vi.fn(async () => Response.json(response));
    vi.stubGlobal("fetch", fetchMock);

    expect(await requestExplanation("session", "candidate", agent)).toEqual(response);
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/review/explain", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: "session", candidate: "candidate", ...fields }),
    });

    const controller = new AbortController();
    const transcript = [{ question: "Earlier question", answer: "Earlier answer" }];
    expect(await askFollowUp("session", "candidate", "Why?", transcript, agent, controller.signal))
      .toEqual(response);
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/review/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: "session", candidate: "candidate", question: "Why?", transcript, ...fields }),
      signal: controller.signal,
    });
  });
});
