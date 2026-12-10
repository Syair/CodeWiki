import { afterEach, expect, it, vi } from "vitest";
import { parseBody } from "@/app/api/http-errors";
import { z } from "zod";
import { _resetAskConversation, submitAskQuestion } from "./ask-store";

afterEach(() => {
  _resetAskConversation();
  vi.unstubAllGlobals();
});

it("bounds six long multibyte Project Ask answers before sending the next request", async () => {
  const answer = "漢".repeat(45_000);
  const agent = { agentId: "claude", model: "sonnet", effort: "medium" };
  const received: { transcript: { answer: string }[] }[] = [];
  const schema = z.object({ transcript: z.array(z.object({ answer: z.string() })) });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const req = new Request(`http://localhost${url}`, init);
    try {
      received.push(await parseBody(req, schema, { bytes: 768 * 1024, timeMs: 15_000 }));
      return Response.json({ status: "answered", answer, pages: [], quotes: [], degraded: false, agent });
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 413 });
    }
  });
  for (let turn = 0; turn < 7; turn++) {
    expect(await submitAskQuestion({ question: `Question ${turn + 1}`, agent })).toEqual({ ok: true });
  }
  expect(received[6].transcript.map(({ answer }) => answer.length)).toEqual(Array(6).fill(8000));
});
