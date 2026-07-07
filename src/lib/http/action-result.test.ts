import { describe, it, expect } from "vitest";
import { readActionResponse } from "./action-result";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("readActionResponse", () => {
  it("parses a JSON success body", async () => {
    const r = await readActionResponse<{ ok: boolean }>(json({ ok: true }));
    expect(r).toEqual({ ok: true, data: { ok: true } });
  });

  it("returns undefined data for a 204 / empty success", async () => {
    const r = await readActionResponse(new Response(null, { status: 204 }));
    expect(r).toEqual({ ok: true, data: undefined });
  });

  it("reads the { error } field on a JSON failure", async () => {
    const r = await readActionResponse(json({ error: "No current project" }, 409));
    expect(r).toEqual({ ok: false, error: "No current project" });
  });

  it("falls back to a plain-text failure body", async () => {
    const r = await readActionResponse(new Response("Missing slug", { status: 400 }));
    expect(r).toEqual({ ok: false, error: "Missing slug" });
  });

  it("falls back to a status line when the body is empty", async () => {
    const r = await readActionResponse(new Response(null, { status: 500 }));
    expect(r).toEqual({ ok: false, error: "Request failed (500)" });
  });

  it("surfaces a 200 body that reports its own failure (catchup needsConfirm)", async () => {
    // A 2xx with ok:false is success at the HTTP layer — the caller inspects data.
    const r = await readActionResponse<{ ok: boolean; needsConfirm: boolean }>(
      json({ ok: false, needsConfirm: true }),
    );
    expect(r).toEqual({ ok: true, data: { ok: false, needsConfirm: true } });
  });
});
