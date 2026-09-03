import { afterEach, describe, it, expect, vi } from "vitest";
import { fetchJson, getJson, postJson, readActionResponse } from "./action-result";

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
    expect(r).toEqual({ ok: false, error: "No current project", status: 409 });
  });

  it("falls back to a plain-text failure body", async () => {
    const r = await readActionResponse(new Response("Missing slug", { status: 400 }));
    expect(r).toEqual({ ok: false, error: "Missing slug", status: 400 });
  });

  it("falls back to a status line when the body is empty", async () => {
    const r = await readActionResponse(new Response(null, { status: 500 }));
    expect(r).toEqual({ ok: false, error: "Request failed (500)", status: 500 });
  });

  it("surfaces a 200 body that reports its own failure (needsConfirm)", async () => {
    // A 2xx with ok:false is success at the HTTP layer — the caller inspects data.
    const r = await readActionResponse<{ ok: boolean; needsConfirm: boolean }>(
      json({ ok: false, needsConfirm: true }),
    );
    expect(r).toEqual({ ok: true, data: { ok: false, needsConfirm: true } });
  });
});

/**
 * `fetchJson` is the whole request, not just the response: the point is that a
 * dropped connection and a route's 409 arrive through the same branch, so no
 * caller needs a try/catch of its own.
 */
describe("fetchJson", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stringifies a body value and sets the JSON header", async () => {
    let seen: RequestInit | undefined;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      seen = init;
      return json({ ok: true });
    });
    const r = await postJson<{ ok: boolean }>("/api/thing", { op: "apply" });
    expect(r).toEqual({ ok: true, data: { ok: true } });
    expect(seen?.method).toBe("POST");
    expect(seen?.body).toBe('{"op":"apply"}');
    expect(seen?.headers).toMatchObject({ "Content-Type": "application/json" });
  });

  it("sends no body or header when there is nothing to send", async () => {
    let seen: RequestInit | undefined;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      seen = init;
      return json({ ok: true });
    });
    await getJson("/api/thing");
    expect(seen?.body).toBeUndefined();
    expect(seen?.headers).toBeUndefined();
    // A read must not be answered from the browser cache.
    expect(seen?.cache).toBe("no-store");
  });

  it("folds a network failure into the same failure shape", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await fetchJson("/api/thing")).toEqual({
      ok: false,
      error: "Failed to fetch",
    });
  });

  it("marks a caller-driven abort so it can be dropped silently", async () => {
    vi.stubGlobal("fetch", async () => {
      const err = new Error("The user aborted a request.");
      err.name = "AbortError";
      throw err;
    });
    expect(await fetchJson("/api/thing")).toEqual({
      ok: false,
      error: "Cancelled",
      aborted: true,
    });
  });
});
