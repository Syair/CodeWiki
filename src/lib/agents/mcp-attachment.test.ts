import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { distBundle } from "../../../bin/dist-layout.mjs";
import { scratchDir } from "@/test/scratch-dir";
import { writeReadOnlyMcpConfig } from "./mcp-attachment";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("read-only MCP attachment", () => {
  it.each([false, true])("uses the correct entry and cleans up (bundle exists: %s)", async (bundled) => {
    const appRoot = await scratchDir("mcp-attachment-");
    roots.push(appRoot);
    const bundle = distBundle(appRoot, "mcp");
    if (bundled) {
      await mkdir(dirname(bundle), { recursive: true });
      await writeFile(bundle, "// fixture, never executed");
    }
    const target = { cwd: join(appRoot, "pinned-code"), wikiDir: join(appRoot, "pinned-wiki"), appRoot };
    const first = await writeReadOnlyMcpConfig(target);
    const second = await writeReadOnlyMcpConfig(target);
    try {
      expect(first.configPath).not.toBe(second.configPath);
      const config = JSON.parse(await readFile(first.configPath, "utf8"));
      expect(config).toEqual({ mcpServers: { codewiki: {
        command: process.execPath,
        args: [bundled ? bundle : join(appRoot, "scripts", "mcp-dev.mjs")],
        env: {
          CODEWIKI_TARGET: target.cwd,
          CODEWIKI_WIKI_DIR: target.wikiDir,
          CODEWIKI_MCP_READONLY: "1",
          CODEWIKI_MCP_AUTHORITY: "unattended",
        },
      } } });
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
    await expect(stat(first.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(first.cleanup()).resolves.toBeUndefined();
  });
});
