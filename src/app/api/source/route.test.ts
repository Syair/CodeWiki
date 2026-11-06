import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SourceWireResponse } from "@/lib/source/wire";
import { scratchDir } from "@/test/scratch-dir";

let dir = "";

// The route resolves its target through the machine-local project registry,
// which is stubbed. The reverse index is real: with no wiki generated, it
// names no citing Page, which keeps this about the highlighting payload.
vi.mock("@/app/api/preamble", () => ({
  requireProjectTarget: async () => ({ cwd: dir, wikiDir: join(dir, ".codewiki") }),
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
    dir = await scratchDir("codewiki-src-");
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
