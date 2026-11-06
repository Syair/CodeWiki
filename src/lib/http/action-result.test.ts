import { afterEach, describe, it, expect, vi } from "vitest";
import {
  describeFailure,
  fetchJson,
  getJson,
  getJsonIfChanged,
  postJson,
  readActionResponse,
  sharedRead,
} from "./action-result";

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
    expect(r).toEqual({
      ok: false,
      error: "No current project",
      status: 409,
      body: { error: "No current project" },
    });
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

describe("getJsonIfChanged", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the validator back and reads a 304 as unchanged", async () => {
    let seen: RequestInit | undefined;
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(null, { status: 304 });
    });
    expect(await getJsonIfChanged("/api/thing", '"v1"')).toEqual({
      ok: true,
      data: { changed: false },
    });
    expect(seen?.headers).toEqual({ "If-None-Match": '"v1"' });
  });

  it("keeps a strong quoted validator and drops anything else", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ phase: "idle" }), { headers: { ETag: '"v2"' } }),
    );
    expect(await getJsonIfChanged("/api/thing", null)).toEqual({
      ok: true,
      data: { changed: true, data: { phase: "idle" }, etag: '"v2"' },
    });

    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ phase: "idle" }), { headers: { ETag: 'W/"v2"' } }),
    );
    const weak = await getJsonIfChanged("/api/thing", null);
    expect(weak.ok && weak.data.changed && weak.data.etag).toBeNull();
  });

  it("reports a failed read as a failure, not as no change", async () => {
    vi.stubGlobal("fetch", async () => json({ error: "No current project" }, 409));
    expect(await getJsonIfChanged("/api/thing", null)).toMatchObject({
      ok: false,
      error: "No current project",
      status: 409,
    });
  });
});

describe("sharedRead", () => {
  it("hands concurrent readers one request and asks again once it settles", async () => {
    let calls = 0;
    const read = sharedRead(async () => ++calls);
    expect(await Promise.all([read(), read()])).toEqual([1, 1]);
    expect(await read()).toBe(2);
  });
});

describe("describeFailure", () => {
  it("keeps the server's own message", async () => {
    const failure = await readActionResponse(json({ error: "Key rejected" }, 400));
    expect(!failure.ok && describeFailure(failure, "Saving the API key")).toBe("Key rejected");
  });

  it("names the request when the server sent only a status", async () => {
    const failure = await readActionResponse(new Response(null, { status: 502 }));
    expect(!failure.ok && describeFailure(failure, "Saving the API key")).toBe(
      "Saving the API key failed (502)",
    );
  });

  it("names the request that never reached the server, and reads an abort as cancelled", () => {
    expect(describeFailure({ ok: false, error: "Failed to fetch" }, "Agent detection")).toBe(
      "Agent detection failed: Failed to fetch",
    );
    expect(
      describeFailure({ ok: false, error: "Cancelled", aborted: true }, "Agent detection"),
    ).toBe("Cancelled");
  });
});
