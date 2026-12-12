import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { sourceFingerprint } from "@/lib/code/hash";
import { matchPath, readApiCalls } from "./api-calls";
import { parsePath, readCalls, readHttpSurface, readRoutes, SCAN_LIMITS } from "./http-routes";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codewiki-api-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function checkout(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

function member(path: string, name: string): ResolvedMember {
  return { identity: path, project: { path, canonicalPath: path, name, addedAt: "2026-11-30T00:00:00.000Z" } };
}

describe("readRoutes", () => {
  it("reads a Next.js route handler's path from where it sits, and its methods from its exports", () => {
    const routes = readRoutes(
      "export async function GET() {}\nexport const POST = async () => {};\n",
      "src/app/api/(admin)/users/[id]/route.ts",
    );

    expect(routes.map((route) => [route.method, route.path, route.framework, route.line])).toEqual([
      ["GET", "/api/users/:id", "next-app", 1],
      ["POST", "/api/users/:id", "next-app", 2],
    ]);
  });

  it("reads a Next.js API route, Express and FastAPI routes", () => {
    expect(readRoutes("export default function handler() {}", "pages/api/orders/index.ts")[0]).toMatchObject({
      path: "/api/orders",
      method: null,
    });
    expect(readRoutes('router.post("/orders/:id/pay", pay);', "src/server.js")[0]).toMatchObject({
      path: "/orders/:id/pay",
      method: "POST",
      framework: "express",
    });
    expect(readRoutes('@app.get("/items/{item_id}")\ndef read(item_id): ...', "main.py")[0]).toMatchObject({
      path: "/items/:item_id",
      method: "GET",
      framework: "fastapi",
    });
  });
});

describe("readCalls", () => {
  it("reads fetch with its method, axios and template literals, and no URL it cannot see", () => {
    const calls = readCalls(
      [
        'await fetch("/api/users");',
        'await fetch(`/api/users/${id}`, { method: "DELETE" });',
        'axios.post("https://api.example.com/orders?x=1", body);',
        "await fetch(`${base}/api/users`);",
        "await fetch(url);",
      ].join("\n"),
      "src/client.ts",
    );

    expect(calls.map((call) => [call.method, call.path, call.absolute, call.line])).toEqual([
      ["GET", "/api/users", false, 1],
      ["DELETE", "/api/users/:id", false, 2],
      ["POST", "/orders", true, 3],
    ]);
  });
});

describe("matchPath", () => {
  it("requires a non-empty rest for a required catch-all only", () => {
    expect(matchPath(parsePath("/docs"), parsePath("/docs/[...slug]"))).toBeNull();
    expect(matchPath(parsePath("/docs"), parsePath("/docs/[[...slug]]"))).toBe("certain");
    expect(matchPath(parsePath("/docs/42"), parsePath("/docs/[...slug]"))).toBe("certain");
    expect(matchPath(parsePath("/docs/42"), parsePath("/docs/[[...slug]]"))).toBe("certain");
  });

  it("is certain when every segment the call spells out is served, and a guess when the call leaves one to run time", () => {
    expect(matchPath(parsePath("/api/users/42"), parsePath("/api/users/[id]"))).toBe("certain");
    expect(matchPath(parsePath("/api/users/${id}"), parsePath("/api/users/me"))).toBe("guess");
    expect(matchPath(parsePath("/api/users"), parsePath("/api/users/[id]"))).toBeNull();
    expect(matchPath(parsePath("/docs/a/b"), parsePath("/docs/[...slug]"))).toBe("certain");
  });
});

describe("readApiCalls", () => {
  it("keeps file order, the byte limit and the fingerprint of each separate read", async () => {
    const files = Object.fromEntries(Array.from({ length: 13 }, (_, i) =>
      [`client-${i}.ts`, `fetch("/orders/${i}");`]));
    const path = await checkout("ordered", {
      ...files,
      "client-05.ts": "x".repeat(SCAN_LIMITS.bytes + 1),
      "empty.ts": "",
    });
    const bytes = Buffer.from([0x2f, 0x2f, 0xff]);
    await writeFile(join(path, "raw.ts"), bytes);
    const observed = new Map<string, string>();
    const surface = await readHttpSurface(path, { onScannedFile: (file, hash) => observed.set(file, hash) });
    expect(surface.truncated).toBe(true);
    const ordered = Object.keys(files).sort();
    expect(surface.calls.map(call => call.file)).toEqual(ordered);
    expect([...observed.keys()]).toEqual([...ordered, "empty.ts", "raw.ts"]);
    for (const file of ordered) expect(observed.get(file)).toBe(sourceFingerprint(files[file]));
    expect(observed.get("empty.ts")).toBe(sourceFingerprint(""));
    expect(observed.get("raw.ts")).toBe(sourceFingerprint(bytes));
  });

  it("joins a front end's request to the service route it reaches, and ignores calls its own routes serve", async () => {
    const web = await checkout("web", {
      "src/app/api/session/route.ts": "export function GET() {}",
      "src/lib/client.ts": 'fetch("/api/session");\nfetch("/api/orders/7", { method: "GET" });\naxios.post("/payments");',
    });
    const service = await checkout("service", {
      "server/routes.js": 'app.get("/api/orders/:id", show);\napp.get("/health", ok);',
    });
    const python = await checkout("billing", { "app/main.py": '@router.post("/payments")\nasync def pay(): ...' });

    const read = await readApiCalls([member(web, "Web"), member(service, "Orders"), member(python, "Billing")]);

    expect(read.calls.map((call) => [call.from, call.to, call.certainty, call.evidence.map((e) => `${e.call.file}:${e.call.line} -> ${e.route.file}:${e.route.line}`)])).toEqual([
      [web, service, "certain", ["src/lib/client.ts:2 -> server/routes.js:1"]],
      [web, python, "certain", ["src/lib/client.ts:3 -> app/main.py:1"]],
    ]);
    expect(read.members.map((m) => [m.name, m.routes, m.calls])).toEqual([
      ["Web", 1, 3],
      ["Orders", 2, 0],
      ["Billing", 1, 0],
    ]);
  });

  it("marks a request two members serve as a guess to each, and one to a named host as a guess", async () => {
    const caller = await checkout("caller", { "a.ts": 'fetch("/status");\nfetch("https://orders.internal/orders");' });
    const one = await checkout("one", { "s.js": 'app.get("/status", s);\napp.get("/orders", o);' });
    const two = await checkout("two", { "s.js": 'app.get("/status", s);' });

    const read = await readApiCalls([member(caller, "Caller"), member(one, "One"), member(two, "Two")]);

    expect(read.calls.map((call) => [call.to, call.certainty, call.evidence.map((e) => e.call.path)])).toEqual([
      [one, "guess", ["/status", "/orders"]],
      [two, "guess", ["/status"]],
    ]);
  });

  it("names a member that cannot be read and still reads the others, and skips node_modules", async () => {
    const vendored = await checkout("vendored", {
      "node_modules/lib/index.js": 'fetch("/x");',
      "src/x.ts": 'app.get("/x", x);',
    });

    const read = await readApiCalls([
      member(join(root, "gone"), "Gone"),
      { identity: join(root, "unregistered"), project: null },
      member(vendored, "Vendored"),
    ]);

    expect(read.members.map((m) => m.gap?.kind ?? null)).toEqual(["source-missing", "not-registered", null]);
    expect(read.members[2]!.calls).toBe(0);
    expect((await readHttpSurface(vendored)).routes.map((route) => route.file)).toEqual(["src/x.ts"]);
  });
});
