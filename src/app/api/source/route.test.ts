import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SourceWireResponse } from "@/lib/source/wire";

let dir = "";

// The route resolves its target through the multi-project registry and the
// reverse index; neither is under test here, so both are stubbed to keep this
// about the highlighting payload the reader consumes.
vi.mock("@/lib/wiki/target", () => ({
  resolveAppWikiTarget: async () => ({ cwd: dir, wikiDir: join(dir, ".codewiki") }),
}));
vi.mock("@/lib/wiki/routing-map", () => ({
  citingPagesFor: async () => [],
}));

const { GET } = await import("./route");

async function fetchSource(path: string): Promise<SourceWireResponse> {
  const res = await GET(
    new Request(`http://localhost/api/source?path=${encodeURIComponent(path)}`),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as SourceWireResponse;
}

describe("GET /api/source highlighting", () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-src-")));
    await writeFile(
      join(dir, "sample.ts"),
      'const greeting = "hello";\n// a comment\n',
      "utf8",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("emits both theme variables so the Source window reads in dark mode", async () => {
    const body = await fetchSource("sample.ts");
    const html = (body.linesHtml ?? []).join("\n");

    expect(body.linesHtml).not.toBeNull();
    expect(html).toContain("--shiki-light:");
    expect(html).toContain("--shiki-dark:");
  });

  it("never bakes a single theme's color into the markup", async () => {
    // A literal `color:#…` pins one theme's ink regardless of the reader's
    // theme — the defect that made the panel unreadable in dark mode.
    const html = ((await fetchSource("sample.ts")).linesHtml ?? []).join("\n");
    expect(html).not.toMatch(/(^|[;"\s])color\s*:/);
  });

  it("keeps one HTML entry per body line, so the reader injects rather than falls back", async () => {
    const body = await fetchSource("sample.ts");
    expect(body.linesHtml).toHaveLength(body.body.split("\n").length);
  });
}, 30_000);
