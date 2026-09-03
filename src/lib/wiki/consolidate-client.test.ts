import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAreaRefreshRequest,
  applyConsolidationOps,
  judgeConsolidationProposal,
  markConsolidated,
  previewAreaRefreshRequest,
  readConsolidation,
} from "./consolidate-client";

/**
 * The one place `/api/consolidate`'s six operations are spelled out. Three
 * surfaces used to each spell them out themselves, so these pin what the route
 * is actually promised: the `op` discriminator per verb, empty Agent fields
 * dropped rather than sent as "", and every failure arriving as a value.
 */

type Call = { url: string; method: string; body: Record<string, unknown> | null };

let calls: Call[];
let respond: (call: Call) => Response;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  calls = [];
  respond = () => json({ ok: true });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return respond(call);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readConsolidation", () => {
  it("reads the status and proposal off a no-store GET", async () => {
    respond = () => json({ status: { due: true }, proposal: { merges: [], reparents: [] } });
    const result = await readConsolidation();
    expect(result.ok && result.data.status).toEqual({ due: true });
    expect(calls[0]).toMatchObject({ url: "/api/consolidate", method: "GET" });
  });

  it("returns the route's own message on failure instead of throwing", async () => {
    respond = () => json({ error: "No current project" }, 409);
    const result = await readConsolidation();
    expect(result).toMatchObject({ ok: false, error: "No current project", status: 409 });
  });
});

describe("applyConsolidationOps", () => {
  it("posts the approved ops under op:apply", async () => {
    respond = () => json({ ok: true, results: { merged: [], reparented: [], failed: [] } });
    const result = await applyConsolidationOps({
      merges: [{ keep: "A", dissolve: "B" }],
    });
    expect(result.ok).toBe(true);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toEqual({
      op: "apply",
      merges: [{ keep: "A", dissolve: "B" }],
    });
  });

  it("carries an ok:false apply through as data, not an error", async () => {
    // A partial failure is the domain's answer, not a transport failure: the
    // surface has to render which single op failed.
    respond = () =>
      json({
        ok: false,
        results: { merged: [], reparented: [], failed: [{ op: "merge A", error: "cycle" }] },
      });
    const result = await applyConsolidationOps({ reparents: [] });
    expect(result.ok).toBe(true);
    expect(result.ok && result.data.ok).toBe(false);
    expect(result.ok && result.data.results.failed[0].error).toBe("cycle");
  });
});

describe("markConsolidated", () => {
  it("posts the dismiss op", async () => {
    respond = () => json({ ok: true, baseline: 12 });
    const result = await markConsolidated();
    expect(result.ok && result.data.baseline).toBe(12);
    expect(calls[0].body).toEqual({ op: "mark-consolidated" });
  });
});

describe("judgeConsolidationProposal", () => {
  it("sends the Agent selection with the judge op", async () => {
    respond = () => json({ ok: true, verdicts: [] });
    await judgeConsolidationProposal({ agentId: "codex", model: "m", effort: "high" });
    expect(calls[0].body).toEqual({
      op: "judge",
      agentId: "codex",
      model: "m",
      effort: "high",
    });
  });

  it("drops empty model and effort rather than sending blanks", async () => {
    // The picker's "unset" is an empty string; the route reads absence.
    respond = () => json({ ok: true, verdicts: [] });
    await judgeConsolidationProposal({ agentId: "codex", model: "", effort: "" });
    expect(calls[0].body).toEqual({ op: "judge", agentId: "codex" });
  });
});

describe("previewAreaRefreshRequest", () => {
  it("posts the strategy and, when chosen, the naming Agent", async () => {
    respond = () => json({ ok: true, preview: { token: "tok", strategy: "assign" } });
    const result = await previewAreaRefreshRequest({
      strategy: "assign",
      agent: { agentId: "codex", model: "m", effort: "" },
    });
    expect(result.ok && result.data.preview.token).toBe("tok");
    expect(calls[0].body).toEqual({
      op: "refresh-areas-preview",
      strategy: "assign",
      agentId: "codex",
      model: "m",
    });
  });

  it("omits the Agent entirely for a mechanical preview", async () => {
    // Boundaries are mechanical; an Agent is needed only to *name* a new Area,
    // so a preview with no Agent selected is a legitimate request.
    respond = () => json({ ok: true, preview: {} });
    await previewAreaRefreshRequest({ strategy: "recluster", agent: null });
    expect(calls[0].body).toEqual({
      op: "refresh-areas-preview",
      strategy: "recluster",
    });
  });
});

describe("applyAreaRefreshRequest", () => {
  it("carries the reviewed token and the edited names", async () => {
    respond = () => json({ ok: true, result: { assigned: 2 } });
    const result = await applyAreaRefreshRequest({
      strategy: "assign",
      token: "tok-abc",
      names: [{ key: "new-0", title: "Coverage", purpose: "why", files: ["a.ts"] }],
      selectedAssignments: ["a.ts"],
      selectedNewAreas: ["new-0"],
    });
    expect(result.ok).toBe(true);
    expect(calls[0].body).toMatchObject({
      op: "refresh-areas-apply",
      token: "tok-abc",
      selectedAssignments: ["a.ts"],
    });
  });

  it("reports a stale-proposal refusal as a message, not a rejection", async () => {
    respond = () => json({ error: "The proposal is stale" }, 409);
    const result = await applyAreaRefreshRequest({
      strategy: "assign",
      token: "tok-old",
      names: [],
    });
    expect(result).toMatchObject({ ok: false, error: "The proposal is stale" });
  });
});

describe("transport failures", () => {
  it("returns the network message rather than rejecting", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    const result = await readConsolidation();
    expect(result).toEqual({ ok: false, error: "Failed to fetch" });
  });

  it("flags an abort so a superseded request can be dropped silently", async () => {
    vi.stubGlobal("fetch", async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    const result = await readConsolidation();
    expect(result).toEqual({ ok: false, error: "Cancelled", aborted: true });
  });
});
