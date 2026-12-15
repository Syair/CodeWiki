import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWorkspaceImpactTools } from "@/lib/mcp/tools/workspace-impact-tools";
import { prepareScenario } from "./experiment-fixture";
import { arms, configureTrial } from "./experiment-live";
import { checkPins, experimentOutput } from "./offline";
import { scenarios } from "./scenarios";
import { inspectTools } from "./tools";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Use the actual restricted stdio server, without starting any model process. */
export async function smoke() {
  const server = new McpServer({ name: "impact-schema", version: "1" });
  registerWorkspaceImpactTools(server, true);
  const production = (await inspectTools(server)).map(tool => ({
    name: tool.name, descriptorBytes: bytes(tool), inputBytes: bytes(tool.inputSchema),
    outputBytes: bytes(tool.outputSchema), descriptionBytes: Buffer.byteLength(tool.description ?? ""),
  }));
  const spec = scenarios[0];
  const f = await prepareScenario(spec);
  const rows = [];
  try {
    checkPins(spec, f);
    for (const arm of arms) {
      const log = join(f.root, arm + ".jsonl");
      const config = join(f.root, arm + ".json");
      await writeFile(log, "");
      const condition = { spec, arm, phase: "cold", inventory: "open", repetition: 1 } as const;
      const { access, tools, overhead, initial } = await configureTrial(condition, f, log);
      await writeFile(config, JSON.stringify(access));
      const client = new Client({ name: "study-smoke", version: "1" });
      try {
        await client.connect(new StdioClientTransport({
          command: process.execPath, args: [fileURLToPath(import.meta.url), "--serve", config],
        }));
        const list = (await client.listTools()).tools;
        assert.deepEqual(list.map(t => t.name), tools);
        assert.equal(bytes(list), overhead.toolListBytes);
        const call = async (name: string, args: Record<string, unknown>, rejected = false) => {
          const result = await client.callTool({ name, arguments: args });
          assert.equal(!!result.isError, rejected, name + " on arm " + arm);
          if (rejected) return;
          const content = result.content as { text: string }[];
          return JSON.parse(content[0].text);
        };
        const files: string[] = await call("list", { prefix: "" });
        assert.deepEqual(files, Object.keys(f.files).sort());
        await call("read", { paths: [files[0]] });
        await call("find", { literal: "export" });
        if (arm === "A") assert.deepEqual(tools.sort(), ["find", "list", "read"]);
        if (arm === "B") await call("detail", { ids: access.issued.slice(0, 2) });
        if (arm === "C" || arm === "D") {
          if (arm === "D") await call("expand", { ids: ["unknown"] }, true);
          const view = arm === "C" ? access.experiment!.initial!.view :
            await call("hint", { mode: "auto", signals: { risk: "http" } });
          assert.equal(view.selected, "hint");
          const ids = view.candidates.slice(0, 2).map((c: { id: string }) => c.id);
          const expansion = await call("expand", { ids });
          assert.ok(expansion.items.length);
          await call("expand", { ids: ids.reverse() }, true);
          if (arm === "D") await call("hint", { mode: "hint" }, true);
        }
        const calls = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
        rows.push({ arm, tools, initial, overhead, calls });
        console.log(arm, tools.join(", "), overhead);
      } finally {
        await client.close();
      }
    }
    await mkdir(experimentOutput, { recursive: true });
    await writeFile(join(experimentOutput, "smoke.json"), JSON.stringify({
      schema: "workspace-impact-progressive/smoke-1", case: spec.id, ...f.basis, production, rows,
    }, null, 2) + "\n");
    console.table(production);
  } finally {
    await f.dispose();
  }
}
