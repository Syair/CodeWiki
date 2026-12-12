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
      return Response.json({ status: "answered", answer, pages: [{ slug: "source" }], quotes: [], degraded: false, agent });
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 413 });
    }
  });
  for (let turn = 0; turn < 7; turn++) {
    expect(await submitAskQuestion({ question: `Question ${turn + 1}`, agent })).toEqual({ ok: true });
  }
  expect(received[6].transcript.map(({ answer }) => answer.length)).toEqual(Array(6).fill(8000));
});

it("keeps ungrounded, partial and abstaining turns out of the next question", async () => {
  const agent = { agentId: "claude", model: "sonnet", effort: "medium" };
  const transcript: unknown[][] = [];
  const responses = [
    { status: "insufficient-evidence", reason: "abstained" },
    { gaps: { missing: 1 } },
    { pages: [] },
    { answer: "Supported." },
    {},
  ];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    transcript.push(JSON.parse(String(init.body)).transcript);
    return Response.json({ status: "answered", pages: [{ slug: "source" }], quotes: [], answer: "Unsafe.", agent, ...responses.shift() });
  });
  for (let i = 0; i < 5; i++) await submitAskQuestion({ question: `Q${i}`, agent });
  expect(transcript[4]).toEqual([{ question: "Q3", answer: "Supported.", pageSlugs: ["source"] }]);
});
