import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { addTool, errorResult, text, type ToolResult } from "@/lib/mcp/tool-registration";
import { OperationError } from "@/lib/outcome";
import {
  MAX_IMPACT_DETAIL_REQUEST_BYTES, MAX_IMPACT_REQUEST_BYTES,
  WORKSPACE_IMPACT_VERSION, workspaceImpactDetailOp, workspaceImpactFailure, workspaceImpactSummaryOp,
} from "@/lib/wiki/operations/workspace-impact-ops";
import {
  WorkspaceImpactDetailSchema,
  WorkspaceImpactLocalDetailRequestSchema,
  WorkspaceImpactLocalRequestSchema,
  WorkspaceImpactSummarySchema,
} from "@/lib/wiki/workspace-impact/schema";
import { agentWorkspacePath } from "@/lib/wiki/workspace/workspace-map-agent";

const SUMMARY_TOOL = "get_workspace_impact";
const DETAIL_TOOL = "get_workspace_impact_detail";

/** The protocol permits omitted arguments; the impact operation owns their V1 refusal. */
export function defaultImpactToolArguments(message: JSONRPCMessage): void {
  if (!("method" in message) || !("id" in message) || message.method !== "tools/call") return;
  const params = message.params;
  if (params && (params.name === SUMMARY_TOOL || params.name === DETAIL_TOOL) && params.arguments === undefined) {
    params.arguments = {};
  }
}

/** Advertise the shared schema and let the operation validate the arguments and own the error. */
function impactInput(schema: z.ZodObject) {
  return z.looseObject({}).meta(z.toJSONSchema(schema, { io: "input", target: "draft-7" }));
}

async function guardImpact<S>(request: unknown, maxBytes: number, run: () => Promise<ToolResult<S>>): Promise<ToolResult<S>> {
  try {
    if (Buffer.byteLength(JSON.stringify(request)) > maxBytes) {
      throw new OperationError("bad-request", `Workspace impact arguments exceed the request byte limit of ${maxBytes} bytes.`);
    }
    return await run();
  } catch (error) {
    const failure = workspaceImpactFailure(error);
    // The text and metadata both carry the message.
    const message = Buffer.byteLength(JSON.stringify(failure.message)) <= 160
      ? failure.message : "Workspace impact request was refused.";
    return {
      ...errorResult(message),
      _meta: { "codewiki/workspace-impact-error": { version: WORKSPACE_IMPACT_VERSION, code: failure.code, message } },
    };
  }
}

export function registerWorkspaceImpactTools(server: McpServer): void {
  addTool(server, SUMMARY_TOOL, {
    title: "Summarize potential Workspace impact",
    description:
      "Start here before editing code or after preparing a diff. Analyze a member of the registered Workspace at " +
      "CODEWIKI_WORKSPACE_DIR. Pass version 1 and a Project id or opaque Workspace member id. Input is a pair of " +
      "local commits, a unified diff with a base ref and worktree or external provenance, or file, symbol, or Feature " +
      "seeds. Inspect coverage and omissions. Pass the returned context and selected item or evidence ids to " +
      "get_workspace_impact_detail. A gap in coverage may require wider investigation.",
    annotations: { readOnlyHint: true },
    inputSchema: impactInput(WorkspaceImpactLocalRequestSchema),
    outputSchema: WorkspaceImpactSummarySchema,
  }, async (request, { signal }) => guardImpact(request, MAX_IMPACT_REQUEST_BYTES, async () => {
    const summary = await workspaceImpactSummaryOp(request, { workspaceLocation: agentWorkspacePath(), signal });
    const next = summary.context
      ? "Inspect coverage, then use get_workspace_impact_detail for selected ids."
      : "Inspect coverage. Obtain a new summary before expanding evidence.";
    return {
      content: text(`Workspace impact returned ${summary.items.length} candidates. ${next}`),
      structuredContent: summary,
    };
  }));

  addTool(server, DETAIL_TOOL, {
    title: "Expand Workspace impact evidence",
    description:
      "Pass version 1, the complete context from a Workspace impact summary, and selected item or evidence ids. " +
      "The same registered Workspace at CODEWIKI_WORKSPACE_DIR and local CodeWiki user state are required. " +
      "Replay uses the original limits. Obtain a fresh summary if the context is refused. Read only the indicated " +
      "code at its stated revision and widen the investigation where coverage is missing.",
    annotations: { readOnlyHint: true },
    inputSchema: impactInput(WorkspaceImpactLocalDetailRequestSchema),
    outputSchema: WorkspaceImpactDetailSchema,
  }, async (request, { signal }) => guardImpact(request, MAX_IMPACT_DETAIL_REQUEST_BYTES, async () => {
    const detail = await workspaceImpactDetailOp(request, { workspaceLocation: agentWorkspacePath(), signal });
    return {
      content: text(`Workspace impact detail returned ${detail.evidence.length} evidence records across ${detail.paths.length} paths. Check coverage before reading the indicated code.`),
      structuredContent: detail,
    };
  }));
}
