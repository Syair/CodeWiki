import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { addTool, guard, text } from "@/lib/mcp/tool-registration";
import { workspaceImpactDetailOp, workspaceImpactSummaryOp } from "@/lib/wiki/operations/workspace-impact-ops";
import {
  WorkspaceImpactDetailSchema,
  WorkspaceImpactLocalDetailRequestSchema,
  WorkspaceImpactLocalRequestSchema,
  WorkspaceImpactSummarySchema,
} from "@/lib/wiki/workspace-impact/schema";
import { agentWorkspacePath } from "@/lib/wiki/workspace/workspace-map-agent";

export function registerWorkspaceImpactTools(server: McpServer): void {
  addTool(server, "get_workspace_impact", {
    title: "Summarize potential Workspace impact",
    description:
      "Start here before editing code or after preparing a diff. Analyze a member of the registered Workspace at " +
      "CODEWIKI_WORKSPACE_DIR. Pass version 1 and a Project id or opaque Workspace member id. Input is a pair of " +
      "local commits, a unified diff with a base ref and worktree or external provenance, or file, symbol, or Feature " +
      "seeds. Inspect coverage and omissions. Pass the returned context and selected item or evidence ids to " +
      "get_workspace_impact_detail. A gap in coverage may require wider investigation.",
    annotations: { readOnlyHint: true },
    inputSchema: WorkspaceImpactLocalRequestSchema,
    outputSchema: WorkspaceImpactSummarySchema,
  }, async (request, { signal }) => guard(async () => {
    const summary = await workspaceImpactSummaryOp(request, { workspaceLocation: agentWorkspacePath(), signal });
    const next = summary.context
      ? "Inspect coverage, then use get_workspace_impact_detail for selected ids."
      : "Inspect coverage. Obtain a new summary before expanding evidence.";
    return {
      content: text(`Workspace impact returned ${summary.items.length} candidates. ${next}`),
      structuredContent: summary,
    };
  }));

  addTool(server, "get_workspace_impact_detail", {
    title: "Expand Workspace impact evidence",
    description:
      "Pass version 1, the complete context from a Workspace impact summary, and selected item or evidence ids. " +
      "The same registered Workspace at CODEWIKI_WORKSPACE_DIR and local CodeWiki user state are required. " +
      "Replay uses the original limits. Obtain a fresh summary if the context is refused. Read only the indicated " +
      "code at its stated revision and widen the investigation where coverage is missing.",
    annotations: { readOnlyHint: true },
    inputSchema: WorkspaceImpactLocalDetailRequestSchema,
    outputSchema: WorkspaceImpactDetailSchema,
  }, async (request, { signal }) => guard(async () => {
    const detail = await workspaceImpactDetailOp(request, { workspaceLocation: agentWorkspacePath(), signal });
    return {
      content: text(`Workspace impact detail returned ${detail.evidence.length} evidence records across ${detail.paths.length} paths. Check coverage before reading the indicated code.`),
      structuredContent: detail,
    };
  }));
}
