import { z, type ZodRawShape } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WikiNotGeneratedError } from "@/lib/wiki/runtime/target";
import { McpUserError } from "@/lib/mcp/operations";
import type { McpToolName } from "@/lib/mcp/tool-names";

/** Minimal view of the tool-callback extra we rely on (progress + cancel). */
export type ToolExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: string;
    params: Record<string, unknown>;
  }) => Promise<void>;
};

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function text(summary: string): { type: "text"; text: string }[] {
  return [{ type: "text", text: summary }];
}

export function errorResult(message: string): ToolResult {
  return { content: text(message), isError: true };
}

/** Run a tool body, mapping caller-facing + unexpected errors to `isError`. */
export async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    // A wiki-not-generated target is a caller-facing condition, same as an
    // McpUserError — the agent pointed us at a repo with no wiki.
    if (err instanceof McpUserError || err instanceof WikiNotGeneratedError) {
      return errorResult(err.message);
    }
    const message = err instanceof Error ? err.message : String(err);
    return errorResult(`Unexpected error: ${message}`);
  }
}

type ToolHandler<I extends ZodRawShape> = (
  args: z.infer<z.ZodObject<I>>,
  extra: ToolExtra,
) => Promise<ToolResult>;

/**
 * Register a tool with fully-typed handler args. The cast is needed only
 * because the SDK bundles its own copy of zod, so its registerTool generics
 * reference a nominally-distinct `$ZodType` brand than this package's zod and
 * won't unify in types. The schemas are valid zod v4 and validate at runtime;
 * the handler keeps real types via `z.infer` on the input shape.
 *
 * `name` is constrained to the declared surface in tool-names.ts so the tool
 * lists asserted by the tests cannot drift from what is registered here.
 */
export function addTool<I extends ZodRawShape>(
  server: McpServer,
  name: McpToolName,
  config: {
    title?: string;
    description?: string;
    inputSchema?: I;
    outputSchema?: ZodRawShape;
  },
  handler: ToolHandler<I>,
): void {
  const register = server.registerTool.bind(server) as unknown as (
    n: string,
    c: unknown,
    h: (a: unknown, e: unknown) => Promise<ToolResult>,
  ) => void;
  register(name, config, handler as (a: unknown, e: unknown) => Promise<ToolResult>);
}
