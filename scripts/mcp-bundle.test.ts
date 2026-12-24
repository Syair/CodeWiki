/**
 * Smoke test for the artifact users actually run.
 *
 * `src/lib/mcp/server.test.ts` exercises the server through an in-memory
 * transport against the TypeScript sources. That proves the logic and nothing
 * about the shipped bundle: three separate packaging regressions reached npm
 * past a green suite — a bundle that was never emitted, a vendored tree-sitter
 * directory the runtime probe no longer looked in, and bin shebangs that no
 * POSIX host could execute.
 *
 * So this one builds the esbuild bundle, spawns `bin/codewiki-mcp.mjs` as a
 * real child process over real stdio, and asks it for its tools the way an
 * external agent would. If the bundle is missing, unloadable, or answers
 * differently from the source, this fails.
 */

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MCP_READ_TOOL_NAMES, MCP_TOOL_NAMES, MCP_UNATTENDED_TOOL_NAMES } from "@/lib/mcp/tool-names";
import { MAX_IMPACT_DIFF_BYTES, WorkspaceImpactDetailSchema, WorkspaceImpactSummarySchema } from "@/lib/wiki/workspace-impact/schema";
import { ImpactExpansionSchema, ImpactHintSchema } from "@/lib/wiki/workspace-impact/hint-schema";
import { createImpactTransportFixture, transportSecret } from "@/test/workspace-impact-transport";
import { expectMermaidSave } from "@/test/mcp-mermaid-save";
import { DIST_DIR, locateBundle } from "../bin/dist-layout.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin", "codewiki-mcp.mjs");
const bundle = join(root, "dist", "mcp", "server.mjs");

// The full pipeline needs a `next build`; `--mcp-only` narrows the build to the
// MCP artifacts, which is the whole surface this test is about.
const BUILD_TIMEOUT_MS = 180_000;

let cwd: string;

/**
 * The spawn environment. The authority is set after `...process.env`, so it
 * overrides whatever the runner exports: GitHub Actions sets CI=true, under
 * which a bundle left to its default runs Unattended.
 */
function spawnEnv(authority: "direct" | "unattended"): Record<string, string> {
  return {
    ...process.env,
    CODEWIKI_TARGET: cwd,
    CODEWIKI_MCP_AUTHORITY: authority,
    CODEWIKI_MCP_IMPACT_HINTS: "0",
  } as Record<string, string>;
}

describe("the packaged codewiki-mcp", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [join(root, "scripts", "build-mcp.mjs"), "--mcp-only"], {
      cwd: root,
      stdio: "pipe",
    });
  }, BUILD_TIMEOUT_MS);

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-mcp-bundle-"));
    await mkdir(join(cwd, ".codewiki"), { recursive: true });
    await writeFile(
      join(cwd, ".codewiki", "alpha.mdx"),
      ["---", "id: ALPHA", "title: Alpha", "type: flow", "generated_at_sha: abc1234", "---", "", "# Alpha", "", "Body text.", ""].join("\n"),
      "utf8",
    );
  });

  afterAll(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  it("emits a bundle and the tree-sitter runtime beside it", () => {
    expect(existsSync(bundle)).toBe(true);
    // The probe in lib/code/treesitter resolves grammars relative to the
    // bundle. When these disagree the server still starts and simply never
    // resolves a symbol — a silent degradation, which is why it shipped.
    expect(existsSync(join(root, "dist", "node_modules", "web-tree-sitter"))).toBe(true);
  });

  it("stops a frame above 16 MiB before its terminating newline arrives", async () => {
    const child = spawn(process.execPath, [bin], {
      cwd, env: { ...process.env, ...spawnEnv("direct") }, stdio: "pipe",
    });
    const closed = once(child, "close");
    let stdout = "";
    let stderr = "";
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const limit = 16 * 1024 * 1024;
    try {
      child.stdin.write(Buffer.alloc(limit + 1, 0x20));
      expect(await Promise.race([closed, delay(10_000, null, { ref: false })])).toEqual([1, null]);
      expect(stderr.trimEnd()).toBe(`codewiki-mcp: stdio frame exceeds ${limit} bytes`);
      expect(stdout).toBe("");
    } finally {
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  }, 20_000);

  it("starts over stdio and lists the same tools the source server exposes", async () => {
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: spawnEnv("direct"),
    });

    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      // The same declaration src/lib/mcp/server.test.ts asserts against, so a
      // tool added to the source can't pass there and go unnoticed here. If
      // this disagrees, the bundle is not the server this repo tests.
      expect(names).toEqual([...MCP_TOOL_NAMES]);
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("drops revalidate_page when spawned Unattended, through the real env parser", async () => {
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: spawnEnv("unattended"),
    });

    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual([...MCP_UNATTENDED_TOOL_NAMES]);
      expect(names).not.toContain("revalidate_page");
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("is the entry Ask spawns from the published server's cwd, and starts read-only there", async () => {
    // Ask's claude transport attaches the bundle by path, found from the web
    // server's cwd: <pkg>/dist in a published install (bin/codewiki.mjs).
    const distDir = join(root, DIST_DIR);
    const entry = locateBundle(distDir, "mcp");
    expect(entry).toBe(bundle);

    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry!],
      cwd: distDir,
      env: { ...spawnEnv("unattended"), CODEWIKI_MCP_READONLY: "1" },
    });

    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual([...MCP_READ_TOOL_NAMES].sort());
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("serves a real page through the bundle, not just a handshake", async () => {
    // tools/list only proves the module loaded. Reading a page proves the
    // inlined lib/wiki subgraph works in the bundled form too.
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: spawnEnv("direct"),
    });

    try {
      await client.connect(transport);
      const out = await client.callTool({ name: "get_page", arguments: { ref: "alpha" } });
      expect(JSON.stringify(out)).toContain("Body text.");
      expect(out).not.toMatchObject({ isError: true });
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  it("saves a Page with a Mermaid chart and rejects invalid chart syntax over stdio", async () => {
    await expectMermaidSave(bin, join(cwd, "mermaid"));
  }, 60_000);

  it("reads and writes a Workspace map at CODEWIKI_WORKSPACE_DIR, marking what it writes unverified", async () => {
    // A save location as the app leaves one, reached by its path alone. The
    // home dir, where its lock lives, is the scratch dir's, never the user's.
    const saved = join(cwd, "saved");
    await mkdir(saved, { recursive: true });
    await writeFile(
      join(saved, "workspace.json"),
      JSON.stringify({ version: 1, id: "ws1", name: "Shop", members: [], createdAt: "2026-12-04T00:00:00.000Z" }),
    );
    const home = join(cwd, "home");
    const client = new Client({ name: "bundle-smoke", version: "0.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      cwd,
      env: { ...spawnEnv("direct"), HOME: home, USERPROFILE: home, CODEWIKI_WORKSPACE_DIR: saved },
    });

    try {
      await client.connect(transport);
      const read = (await client.callTool({ name: "get_workspace_map", arguments: {} })) as { structuredContent?: { revision: string } };
      expect(read).not.toMatchObject({ isError: true });
      const added = (await client.callTool({
        name: "edit_workspace_external",
        arguments: { baseRevision: read.structuredContent!.revision, op: "add", key: "sqs:orders", kind: "queue", name: "Orders" },
      })) as { structuredContent?: { revision: string } };
      expect(added).not.toMatchObject({ isError: true });
      const connection = (await client.callTool({
        name: "edit_workspace_connection",
        arguments: {
          baseRevision: added.structuredContent!.revision,
          op: "add",
          from: { external: "sqs:orders" },
          to: { projectId: "01J00000000000000000000001", featureId: "01J00000000000000000000002" },
          verb: "triggers",
        },
      })) as { structuredContent?: { connectionId: string } };
      expect(connection).not.toMatchObject({ isError: true });
      const file = JSON.parse(await readFile(join(saved, "workspace-map.json"), "utf8"));
      expect(file).toMatchObject({
        schemaVersion: 5,
        externals: [{ key: "sqs:orders", unverified: true }],
        connections: [{ connectionId: connection.structuredContent!.connectionId, unverified: true }],
      });

      // Once a person approved the External (the app drops the mark), the endpoint will not remove it.
      await writeFile(
        join(saved, "workspace-map.json"),
        `${JSON.stringify({ schemaVersion: 3, externals: [{ key: "stripe", kind: "third-party-api", name: "Stripe", note: "" }], connections: [] }, null, 2)}\n`,
      );
      const approved = (await client.callTool({ name: "get_workspace_map", arguments: {} })) as { structuredContent?: { revision: string } };
      const refused = (await client.callTool({
        name: "edit_workspace_external",
        arguments: { baseRevision: approved.structuredContent!.revision, op: "remove", key: "stripe" },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("a person removes it, in the app");
    } finally {
      await client.close().catch(() => {});
    }
  }, 60_000);

  describe("packaged Workspace impact", () => {
    const summarize = "get_workspace_impact";
    const expand = "get_workspace_impact_detail";
    let fixture: Awaited<ReturnType<typeof createImpactTransportFixture>>;
    let home: string;

    beforeAll(async () => {
      const workspaceRoot = join(cwd, "impact");
      home = join(workspaceRoot, "home");
      await mkdir(home, { recursive: true });
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      try {
        fixture = await createImpactTransportFixture(workspaceRoot);
      } finally {
        vi.unstubAllEnvs();
      }
    }, 20_000);

    async function withImpactClient<T>(
      run: (client: Client, pid: number) => Promise<T>, overrides: Record<string, string> = {},
    ) {
      const client = new Client({ name: "impact-bundle-smoke", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin],
        cwd: fixture.outside,
        env: {
          ...spawnEnv("unattended"), HOME: home, USERPROFILE: home, CODEWIKI_MCP_READONLY: "1",
          CODEWIKI_WORKSPACE_DIR: fixture.location, CODEWIKI_TARGET: fixture.outside,
          CODEWIKI_MCP_IMPACT_HINTS: "1",
          CODEWIKI_WIKI_DIR: join(fixture.outside, ".codewiki"),
          ...overrides,
        },
        stderr: "pipe",
      });
      try {
        await client.connect(transport);
        expect(transport.pid).toBeGreaterThan(0);
        return await run(client, transport.pid!);
      } finally {
        await client.close().catch(() => {});
      }
    }

    const impactRequest = () => ({
      version: 1, member: fixture.member,
      input: { kind: "diff", base: fixture.base, source: "external", diff: fixture.diff },
    });

    it("expands a multi-member impact context after an MCP restart and refuses changed evidence", async () => {
      const first = await withImpactClient(async (client, pid) => {
        const result = await client.callTool({ name: summarize, arguments: impactRequest() });
        const summary = WorkspaceImpactSummarySchema.parse(result.structuredContent);
        expect(summary.members.map(({ projectId }) => projectId)).toHaveLength(2);
        expect(summary.members.map(({ projectId }) => projectId)).not.toContain(fixture.outsideId);
        expect(summary.input).toMatchObject({ kind: "diff", base: fixture.base, source: "external" });
        expect(summary.context).not.toBeNull();
        const item = summary.items.find(({ reach }) => reach === "expanded");
        expect(item).toBeDefined();
        expect(JSON.stringify(result)).not.toContain(transportSecret);
        return { pid, context: summary.context, itemId: item!.id };
      });
      const args = { version: 1, context: first.context, ids: [first.itemId] };
      await withImpactClient(async (client, pid) => {
        expect(pid).not.toBe(first.pid);
        const result = await client.callTool({ name: expand, arguments: args });
        const detail = WorkspaceImpactDetailSchema.parse(result.structuredContent);
        expect(detail.analysisId).toBe(first.context?.analysisId);
        expect(detail.paths).toContainEqual(expect.objectContaining({ itemId: first.itemId }));
        expect(detail.evidence.some(({ kind }) => kind === "package-dependency" || kind === "http-observation")).toBe(true);
        expect(JSON.stringify(result)).not.toContain(transportSecret);
      });

      const source = join(fixture.consumer, "client.ts");
      const previous = await readFile(source);
      try {
        await appendFile(source, "\n// Snapshot has changed.\n");
        await withImpactClient(async (client) => {
          const result = await client.callTool({ name: expand, arguments: args });
          expect(result).toMatchObject({
            isError: true, content: [{ text: expect.stringContaining("evidence changed") }],
            _meta: { "codewiki/workspace-impact-error": { version: 1, code: "conflict" } },
          });
        });
      } finally {
        await writeFile(source, previous);
      }
    }, 30_000);

    it("expands a compact hint across read-only stdio sessions with no V1 context or source text", async () => {
      const first = await withImpactClient(async (client, pid) => {
        const response = await client.callTool({ name: "get_workspace_impact_hint", arguments: { ...impactRequest(), mode: "hint" } });
        const hint = ImpactHintSchema.parse(response.structuredContent);
        expect(hint.status).toBe("partial");
        expect(hint.context?.id).toMatch(/^ih_/);
        expect(JSON.stringify(response)).not.toContain(transportSecret);
        return { pid, context: hint.context, ids: hint.candidates.slice(0, 2).map(c => c.id) };
      });
      await withImpactClient(async (client, pid) => {
        expect(pid).not.toBe(first.pid);
        const result = await client.callTool({ name: "get_workspace_impact_expansion",
          arguments: { version: 1, mode: "expand", context: first.context, ids: first.ids } });
        expect(ImpactExpansionSchema.parse(result.structuredContent).items.length).toBeGreaterThan(0);
        expect(JSON.stringify(result)).not.toContain(transportSecret);
      });
    }, 30_000);

    it("enforces version, Workspace scope and inherited output ceilings over packaged stdio", async () => {
      await withImpactClient(async (client) => {
        const request = impactRequest();
        const toolList = (await client.listTools()).tools;
        expect(toolList).toEqual(expect.arrayContaining([summarize, expand].map((name) =>
          expect.objectContaining({ name, annotations: { readOnlyHint: true }, outputSchema: expect.any(Object) }))));
        expect(toolList.find(({ name }) => name === summarize)?.inputSchema).toMatchObject({
          additionalProperties: false,
          required: expect.arrayContaining(["version", "member", "input"]),
          properties: { version: { const: 1 }, member: expect.any(Object), input: expect.any(Object) },
        });
        expect(toolList.find(({ name }) => name === expand)?.inputSchema).toMatchObject({
          additionalProperties: false, required: expect.arrayContaining(["version", "context", "ids"]),
        });

        for (const args of [
          { ...request, version: 2 },
          { ...request, workspaceId: fixture.workspace.id },
          { ...request, limits: { depth: 6 } },
        ]) {
          const invalid = await client.callTool({ name: summarize, arguments: args });
          expect(invalid).toMatchObject({
            isError: true, _meta: { "codewiki/workspace-impact-error": { version: 1, code: "bad-request" } },
          });
        }
        const wide = await client.callTool({
          name: summarize, arguments: { ...request, input: { ...request.input, diff: "é".repeat(MAX_IMPACT_DIFF_BYTES / 2 + 1) } },
        });
        expect(wide).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("256 KiB input limit") }] });
        const outside = await client.callTool({ name: summarize, arguments: { ...request, member: fixture.outsideId } });
        expect(outside).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("does not belong to this Workspace") }] });

        const limits = { items: 1, summaryBytes: 12288, detailItems: 0, detailBytes: 1024 };
        const response = await client.callTool({ name: summarize, arguments: { ...request, limits } });
        const summary = WorkspaceImpactSummarySchema.parse(response.structuredContent);
        expect(summary.items).toHaveLength(1);
        expect(summary.omittedItems).toBeGreaterThan(0);
        expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(limits.summaryBytes);
        const args = { version: 1, context: summary.context, ids: [summary.items[0]!.id] };
        const forged = await client.callTool({ name: expand, arguments: { ...args, ids: ["ii_" + "0".repeat(64)] } });
        expect(forged).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("was not issued") }] });
        const expanded = await client.callTool({ name: expand, arguments: args });
        const detail = WorkspaceImpactDetailSchema.parse(expanded.structuredContent);
        expect(detail.omittedEvidence).toBeGreaterThan(0);
        expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThanOrEqual(limits.detailBytes);
      });
    }, 30_000);

    it("redacts an oversized unknown key and returns a bounded V1 error on both impact tools", async () => {
      await withImpactClient(async (client) => {
        const key = "private-unknown-key".padEnd(17_008, "x");
        for (const name of [summarize, expand, "get_workspace_impact_hint", "get_workspace_impact_expansion"]) {
          const result = await client.callTool({ name, arguments: { ...impactRequest(), [key]: true } });
          const serialized = JSON.stringify(result);
          expect(Buffer.byteLength(serialized)).toBeLessThan(512);
          expect(serialized).not.toContain("private-unknown-key");
          expect(result).toMatchObject({
            isError: true,
            _meta: { "codewiki/workspace-impact-error": { version: 1, code: "bad-request" } },
          });
          const absent = await client.callTool({ name });
          expect(absent).toMatchObject({
            isError: true,
            _meta: { "codewiki/workspace-impact-error": { version: 1, code: "bad-request" } },
          });
        }
      });
    });

    it("refuses over-budget impact requests without closing the stdio session", async () => {
      await withImpactClient(async (client) => {
        const request = impactRequest();
        for (const [name, arguments_] of [
          [summarize, { ...request, input: { ...request.input, diff: "x".repeat(1_597_440) } }],
          [expand, { padding: "x".repeat(16 * 1024) }],
        ] as const) {
          const result = await client.callTool({ name, arguments: arguments_ });
          expect(result).toMatchObject({
            isError: true,
            content: [{ text: expect.stringContaining("request byte limit") }],
            _meta: { "codewiki/workspace-impact-error": { version: 1, code: "bad-request" } },
          });
          expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(512);
        }
        expect((await client.listTools()).tools.map(({ name }) => name)).toContain(summarize);
      });
    });

    it("updates an existing Page with a 1,542,936-byte fenced JSON Lines body", async () => {
      await withImpactClient(async (client) => {
        const title = "Fixture data format";
        const created = await client.callTool({
          name: "save_page", arguments: { title, type: "module", body: `# ${title}\n\nInitial data format.\n` },
        });
        expect(created).toMatchObject({ structuredContent: { status: "created" } });
        const { page } = created.structuredContent as { page: { id: string; slug: string } };

        // JSON Lines exercises the wire expansion for quote-heavy MDX in a real update.
        const bodySize = 1_542_936;
        const prefix = "# " + title + "\n\n```jsonl\n";
        const suffix = "```\n";
        const line = (width: number) => JSON.stringify({ row: 1, status: "ok", payload: "x".repeat(width) }) + "\n";
        const lines = line(16).repeat(28_639);
        const body = prefix + lines + line(bodySize - prefix.length - lines.length - suffix.length - line(0).length) + suffix;
        const request = { name: "save_page", arguments: { id: page.id, title, type: "module", body } };
        expect(Buffer.byteLength(body)).toBe(bodySize);
        const frame = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: request });
        expect(Buffer.byteLength(frame)).toBeGreaterThanOrEqual(1_858_122);

        const updated = await client.callTool(request);
        expect(updated).toMatchObject({ structuredContent: { status: "updated", page: { id: page.id, slug: page.slug } } });
        const stored = await readFile(join(fixture.outside, ".codewiki", `${page.slug}.mdx`), "utf8");
        expect(stored.includes(body.trimEnd())).toBe(true);
      }, { CODEWIKI_MCP_READONLY: "0", CODEWIKI_MCP_AUTHORITY: "direct" });
    }, 60_000);
  });
});
