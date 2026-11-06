import { z, type ZodRawShape } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { classifyError, type ClassifiedError } from "@/lib/outcome";
import { resolveAgentWikiTarget, type WikiTarget } from "@/lib/wiki/store/target";
import type { McpToolName } from "@/lib/mcp/tool-names";

/** Minimal view of the tool-callback extra we rely on (progress + cancel). */
type ToolExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: string;
    params: Record<string, unknown>;
  }) => Promise<void>;
};

/**
 * A tool's answer. `S` is what its output schema accepts, so a handler that
 * returns a value its schema would refuse at runtime (an enum value or field
 * type the schema lacks) fails the build instead of the SDK's output check.
 */
export type ToolResult<S = Record<string, unknown>> = {
  content: { type: "text"; text: string }[];
  structuredContent?: S;
  isError?: boolean;
};

export function text(summary: string): { type: "text"; text: string }[] {
  return [{ type: "text", text: summary }];
}

/** A refusal carries no structured content, so it fits every tool's answer. */
export function errorResult(message: string): ToolResult<never> {
  return { content: text(message), isError: true };
}

/**
 * The WikiTarget one call acts on: the agent adapter (ADR-0020), with the
 * call's own `cwd` when it names one. A target that cannot be read is a
 * `not-found` refusal (`WikiNotGeneratedError`), reported like any other.
 */
export function callTarget(cwd: string | undefined): Promise<WikiTarget> {
  return resolveAgentWikiTarget(cwd);
}

/** A classified refusal as the text an Agent reads. */
function refusalText(refusal: ClassifiedError): string {
  return refusal.issues ? `${refusal.message}: ${refusal.issues.join("; ")}` : refusal.message;
}

/**
 * Run a tool body, mapping a thrown refusal to `isError` with its own words
 * and anything else to `isError` marked unexpected. Every class is the
 * caller's to act on here; which one only words what HTTP and the CLI say.
 */
export async function guard<S>(fn: () => Promise<ToolResult<S>>): Promise<ToolResult<S>> {
  try {
    return await fn();
  } catch (err) {
    const refusal = classifyError(err);
    if (refusal) return errorResult(refusalText(refusal));
    const message = err instanceof Error ? err.message : String(err);
    return errorResult(`Unexpected error: ${message}`);
  }
}

type ToolHandler<I extends ZodRawShape, O extends ZodRawShape> = (
  args: z.infer<z.ZodObject<I>>,
  extra: ToolExtra,
) => Promise<ToolResult<z.infer<z.ZodObject<O>>>>;

/**
 * Register a tool with fully-typed handler args. The cast is needed only
 * because the SDK bundles its own copy of zod, so its registerTool generics
 * reference a nominally-distinct `$ZodType` brand than this package's zod and
 * won't unify in types. The schemas are valid zod v4 and validate at runtime;
 * the handler keeps real types via `z.infer` on the input shape, and its
 * structured answer is held to `z.infer` of the output shape, so a domain
 * value the output schema would refuse fails the build.
 *
 * `name` is constrained to the declared surface in tool-names.ts so the tool
 * lists asserted by the tests cannot drift from what is registered here.
 */
export function addTool<I extends ZodRawShape, O extends ZodRawShape = ZodRawShape>(
  server: McpServer,
  name: McpToolName,
  config: {
    title?: string;
    description?: string;
    inputSchema?: I;
    outputSchema?: O;
  },
  handler: ToolHandler<I, O>,
): void {
  const register = server.registerTool.bind(server) as unknown as (
    n: string,
    c: unknown,
    h: (a: unknown, e: unknown) => Promise<ToolResult>,
  ) => void;
  register(name, config, handler as (a: unknown, e: unknown) => Promise<ToolResult>);
}
