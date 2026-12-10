import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as gitPort from "@/lib/git";
import { EXIT } from "@/cli/io";
import { workspaceImpactCommand } from "@/cli/workspace-impact";
import { MAX_IMPACT_DETAIL_REQUEST_BYTES, MAX_IMPACT_REQUEST_BYTES } from "@/lib/wiki/operations/workspace-impact-ops";
import { WorkspaceImpactSummarySchema } from "@/lib/wiki/workspace-impact/schema";
import * as impactSnapshot from "@/lib/wiki/workspace-impact/snapshot";
import { scratchDir } from "@/test/scratch-dir";
import { createImpactTransportFixture, transportRoute, transportSecret } from "@/test/workspace-impact-transport";
import { POST as detail } from "./detail/route";
import { POST as summary } from "./route";

const url = "http://localhost/api/workspaces/impact";
const headers = { host: "localhost", origin: "http://localhost" };
const json = (value: unknown, signal?: AbortSignal) =>
  new Request(url, { method: "POST", headers, body: JSON.stringify(value), signal });
const streamRequest = (body: ReadableStream<Uint8Array>, signal?: AbortSignal) =>
  new Request(url, Object.assign({ method: "POST", headers, body, signal }, { duplex: "half" }));

describe("the Workspace impact HTTP boundary", () => {
  let root: string;
  let fixture: Awaited<ReturnType<typeof createImpactTransportFixture>>;
  const request = () => ({
    version: 1, workspaceId: fixture.workspace.id, member: fixture.member,
    input: { kind: "seeds", seeds: [{ kind: "symbol", path: transportRoute, symbol: "GET" }] },
  });

  beforeAll(async () => {
    root = await scratchDir("impact-http-");
    const home = join(root, "home");
    await mkdir(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEWIKI_TARGET", join(root, "outside"));
    fixture = await createImpactTransportFixture(root);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("uses the explicit Workspace and Project id, withholds source and refuses an outside Project id", async () => {
    const response = await summary(json(request()));
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const result = WorkspaceImpactSummarySchema.parse(JSON.parse(text));
    expect(result.members).toHaveLength(2);
    expect(result.items.some(({ reach }) => reach === "expanded")).toBe(true);
    expect(text).not.toContain(transportSecret);
    expect(text).not.toContain(fixture.outside);
    expect((await summary(json({ ...request(), member: fixture.outsideId }))).status).toBe(404);
  });

  it("answers the V1 response without checkout tokens unless the request asks for them (COD-309 review)", async () => {
    const plain = await (await summary(json(request()))).text();
    expect(plain).not.toContain("checkoutToken");
    const asked = WorkspaceImpactSummarySchema.parse(await (await summary(json({ ...request(), include: ["checkoutTokens"] }))).json());
    expect(asked.members.some(({ checkoutToken }) => /^[0-9a-f]{64}$/.test(checkoutToken ?? ""))).toBe(true);
    expect(asked.analysisId).toBe(WorkspaceImpactSummarySchema.parse(JSON.parse(plain)).analysisId);
    expect((await summary(json({ ...request(), include: ["paths"] }))).status).toBe(400);
    expect((await summary(json({ ...request(), include: [] }))).status).toBe(400);
  });

  it("rejects malformed JSON, unsupported versions, invalid refs, forged ids and over-ceiling limits", async () => {
    expect((await summary(new Request(url, { method: "POST", body: "{", headers }))).status).toBe(400);
    const rejected = await summary(json({ ...request(), version: 2, [transportSecret]: "private" }));
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain(transportSecret);
    expect((await summary(json({ ...request(), limits: { depth: 6 } }))).status).toBe(400);

    const unknown = await summary(json({ ...request(), input: { kind: "commits", base: "no-such-ref", head: "HEAD" } }));
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: expect.stringContaining("did not resolve") });

    const result = WorkspaceImpactSummarySchema.parse(await (await summary(json(request()))).json());
    const read = { version: 1, workspaceId: result.workspaceId, context: result.context, ids: ["ii_" + "0".repeat(64)] };
    expect((await detail(json(read))).status).toBe(400);
    expect((await detail(json({ ...read, workspaceId: "different-workspace" }))).status).toBe(400);
  });

  it("bounds streamed uploads by bytes, including an undelimited detail body", async () => {
    const cancel = vi.fn();
    const huge = streamRequest(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(MAX_IMPACT_DETAIL_REQUEST_BYTES + 1)); },
      cancel,
    }));
    expect((await detail(huge)).status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    const header = new Request(url, { method: "POST", body: "{}", headers: { ...headers, "content-length": String(MAX_IMPACT_REQUEST_BYTES + 1) } });
    expect((await summary(header)).status).toBe(413);
  });

  it("cancels a stalled upload and a running analysis through Request.signal", async () => {
    const upload = new AbortController();
    const stopped = vi.fn();
    const reading = summary(streamRequest(new ReadableStream({ cancel: stopped }), upload.signal));
    upload.abort();
    expect((await reading).status).toBe(408);
    expect(stopped).toHaveBeenCalledOnce();

    const analysis = new AbortController();
    const runGit = gitPort.runGit;
    const probe = vi.spyOn(gitPort, "runGit").mockImplementationOnce((...args) => {
      analysis.abort();
      return runGit(...args);
    });
    try {
      const response = await summary(json(request(), analysis.signal));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        context: null, items: [], coverage: [{ stage: "scope", status: "not-scanned", code: "analysis-cancelled" }],
      });
      expect(probe).toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });

  it("forwards CLI cancellation through the shared operation while Git is running", async () => {
    const controller = new AbortController();
    const runGit = gitPort.runGit;
    const probe = vi.spyOn(gitPort, "runGit").mockImplementationOnce((...args) => {
      controller.abort();
      return runGit(...args);
    });
    const out: string[] = [];
    const dispose = vi.fn();
    try {
      const status = await workspaceImpactCommand([
        "summary", "--workspace", fixture.location, "--member", fixture.member, "commits", fixture.base, fixture.head,
      ], {
        cwd: fixture.outside, env: {}, interactive: false, stdout: (line) => out.push(line), stderr: vi.fn(),
        startCancellation: () => ({ signal: controller.signal, dispose }),
      });
      expect(status).toBe(EXIT.partial);
      expect(JSON.parse(out.join(""))).toMatchObject({ context: null, coverage: [expect.objectContaining({ code: "analysis-cancelled" })] });
      expect(probe).toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      probe.mockRestore();
    }
  });

  it.each(["deadline", "cancelled"] as const)("gives CLI and HTTP the same %s outcome during the definition read", async (reason) => {
    let current = new AbortController();
    const readExact = impactSnapshot.readExact;
    const definition = vi.fn();
    const read = vi.spyOn(impactSnapshot, "readExact").mockImplementation(async (...args) => {
      if (args[1] === "workspace.json") {
        definition();
        if (reason === "deadline") await delay(2380);
        else current.abort();
      }
      return readExact(...args);
    });
    try {
      const input = { kind: "commits", base: fixture.base, head: fixture.head };
      const result = await summary(json({ ...request(), input, limits: { timeMs: 2000 } }, current.signal));
      expect(result.status).toBe(200);
      const expected = WorkspaceImpactSummarySchema.parse(await result.json());
      expect(expected).toMatchObject({ context: null, coverage: [{ code: `analysis-${reason}` }] });

      current = new AbortController();
      const out: string[] = [];
      const stderr = vi.fn();
      const status = await workspaceImpactCommand([
        "summary", "--workspace", fixture.location, "--member", fixture.member, "--limits", '{"timeMs":2000}',
        "commits", fixture.base, fixture.head,
      ], {
        cwd: fixture.outside, env: {}, interactive: false, stdout: (line) => out.push(line), stderr,
        startCancellation: () => ({ signal: current.signal, dispose: vi.fn() }),
      });
      expect(definition).toHaveBeenCalledTimes(2);
      expect(status).toBe(EXIT.partial);
      expect(stderr).not.toHaveBeenCalled();
      expect(WorkspaceImpactSummarySchema.parse(JSON.parse(out.join("")))).toEqual({ ...expected, workspaceId: null });
    } finally {
      read.mockRestore();
    }
  });
});
