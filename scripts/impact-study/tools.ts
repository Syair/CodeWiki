import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { LocalImpactHintRequestSchema } from "@/lib/wiki/workspace-impact/hint-schema";
import { compact, detail, expand, type BoundQuery, type summary } from "./impact";
import type { Fixture } from "./fixtures";

export type Arm = "A" | "B" | "C" | "D";
export type Inventory = "listed" | "open";
type Hint = ReturnType<typeof compact>;

// The study server owns all paths, revisions, input and contexts. The reader
// can only narrow the server's selection, never substitute a different one.
export type Access = Pick<Fixture, "state" | "workspace" | "files"> & {
  context?: ReturnType<typeof summary>["context"];
  issued: string[];
  log: string;
  experiment?: { arm: Arm; inventory: Inventory; initial?: Hint; query?: BoundQuery };
};
export const maxCalls = 12;
export const tools = ["read", "find", "detail"];
const batch = z.strictObject({ ids: z.array(z.string().max(128)).min(1).max(5) });
type CallOutput = { value: unknown; stats?: object; input?: string[]; routing?: object };

export function hintMetrics(hint: Hint) {
  const { view } = hint;
  return {
    requested: view.requested, selected: view.selected, reason: view.reason, status: view.status,
    omitted: view.omitted, gaps: view.gaps, candidates: view.candidates.length,
    targets: view.candidates.flatMap(c => c.anchor?.basis === "current"
      ? [view.members[c.member].name + "/" + c.anchor.path] : []),
  };
}

export function studyServer(access: Access) {
  const server = new McpServer({ name: "study", version: "1" });
  const { experiment } = access;
  const automatic = experiment && (experiment.arm === "B" || experiment.arm === "C") ? 1 : 0;
  // A restarted server still charges previous attempts. A lost D context
  // cannot be recovered by giving the reader a second automatic budget.
  const history: { tool: string; input: string[] }[] = existsSync(access.log)
    ? readFileSync(access.log, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
  let calls = automatic + history.length;
  let hint = experiment?.arm === "C" ? experiment.initial : undefined;
  let queried = history.some(row => row.tool === "hint");
  const repeated = new Set(history.filter(row => row.input.length && (row.tool === "expand" || row.tool === "detail"))
    .map(row => JSON.stringify(row.input)));

  function register<S extends z.ZodObject>(
    tool: string, description: string, schema: S, generate: (args: z.infer<S>) => CallOutput,
  ) {
    // Charge malformed selections too, before parsing. Neither validation
    // diagnostics nor arbitrary caller text belongs in the experiment log.
    server.registerTool(tool, { description, inputSchema: z.looseObject({}).meta(z.toJSONSchema(schema, { target: "draft-7" })) },
      (args) => {
        const start = performance.now();
        let result: CallOutput | undefined;
        let failure: string | undefined;
        try {
          if (++calls > maxCalls) throw new Error("budget");
          result = generate(schema.parse(args));
        } catch (error) {
          const reason = error instanceof Error ? error.message : "";
          failure = ["budget", "repeat", "unissued"].includes(reason) ? reason : "invalid-or-unavailable";
        }
        const text = result ? JSON.stringify(result.value) : failure === "budget"
          ? "Tool budget exhausted. Report unresolved scope and finish."
          : "Invalid, repeated or unavailable selection. Search source or report unresolved scope.";
        appendFileSync(access.log, JSON.stringify({
          tool, input: result?.input ?? [], error: !!failure, failure, ms: Math.round(performance.now() - start),
          bytes: Buffer.byteLength(text), stats: result?.stats, routing: result?.routing,
        }) + "\n");
        return { content: [{ type: "text" as const, text }], isError: !!failure };
      });
  }

  register("read", "Read up to three files in the supplied snapshot by exact path.",
    z.strictObject({ paths: z.array(z.string().max(128)).min(1).max(3) }), ({ paths }) => ({
      input: paths, value: Object.fromEntries(paths.map(path => {
        if (!Object.hasOwn(access.files, path)) throw new Error("Missing");
        return [path, access.files[path]];
      })),
    }));
  register("find", "Find a case-sensitive literal in all source files and manifests. Returns matching lines by path.",
    z.strictObject({ literal: z.string().min(1).max(80) }), ({ literal }) => ({
      value: Object.entries(access.files).flatMap(([file, text]) =>
        text.split("\n").filter(line => line.includes(literal)).map(line => ({ file, line }))),
    }));
  if (experiment?.inventory === "open") {
    register("list", "List snapshot files matching a literal path prefix.",
      z.strictObject({ prefix: z.string().max(128) }), ({ prefix }) => ({
        value: Object.keys(access.files).filter(path => path.startsWith(prefix)).sort(),
      }));
  }

  function select(ids: string[], issued: string[]) {
    const unique = [...new Set(ids)].sort();
    if (unique.some(id => !issued.includes(id))) throw new Error("unissued");
    const key = JSON.stringify(unique);
    if (experiment && repeated.has(key)) throw new Error("repeat");
    if (experiment && repeated.size >= 2) throw new Error("budget");
    repeated.add(key);
    return unique;
  }
  if (access.context && (!experiment || experiment.arm === "B")) {
    register("detail", "Expand one to five item or evidence ids from your CodeWiki summary.", batch, ({ ids }) => {
      const input = select(ids, access.issued);
      const result = detail(access, access.context!, input);
      return { value: result.view, stats: result.stats, input };
    });
  }
  if (experiment?.arm === "D" && experiment.query) {
    register("hint", "Optional once for this change. Use auto with observed signals, or hint for leads. Search beyond gaps.",
      LocalImpactHintRequestSchema.pick({ mode: true, signals: true }), ({ mode, signals }) => {
        if (queried) throw new Error("repeat");
        queried = true;
        hint = compact(access, experiment.query!, mode, signals);
        return { value: hint.view, stats: hint.stats, routing: hintMetrics(hint), input: [mode] };
      });
  }
  if (experiment?.arm === "C" || experiment?.arm === "D") {
    register("expand", "Inspect up to five ids from the current hint when source anchors are insufficient.", batch, ({ ids }) => {
      if (!hint?.context) throw new Error("unissued");
      const input = select(ids, hint.view.candidates.flatMap(c => c.id ? [c.id] : []));
      const result = expand(access, hint.context, input);
      return { value: result.view, stats: result.stats, input,
        routing: { selected: "expand", omitted: result.view.omitted, gaps: result.view.gaps } };
    });
  }
  return server;
}

export async function studyToolList(access: Access) {
  return inspectTools(studyServer(access));
}

export async function inspectTools(server: McpServer) {
  const client = new Client({ name: "study-overhead", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    return (await client.listTools()).tools;
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

export async function serve(path: string) {
  const access: Access = JSON.parse(readFileSync(path, "utf8"));
  await studyServer(access).connect(new StdioServerTransport());
}
