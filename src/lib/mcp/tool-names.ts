/**
 * The Live endpoint's tool surface, by name.
 *
 * This is the single declaration the registration code and both tool-list
 * tests (`server.test.ts` against the sources, `scripts/mcp-bundle.test.ts`
 * against the shipped bundle) read from, so the two can no longer disagree
 * with each other or with what `createCodewikiMcpServer` registers:
 *
 * - `addTool` (tool-registration.ts) accepts only an `McpToolName`, so a tool
 *   registered under a name missing here fails to typecheck;
 * - the tests assert `tools/list` equals these lists exactly, so a name kept
 *   here after its registration is removed fails at runtime.
 *
 * Deliberately a leaf module with no imports: the bundle smoke test imports it
 * without dragging the wiki library into a test about packaging.
 */

/**
 * Tools that survive the `CODEWIKI_MCP_READONLY` gate — every read op plus
 * the health reads (dedup precheck, coverage, drift), which mutate nothing.
 */
export const MCP_READ_TOOL_NAMES = [
  "capability_search",
  "check_dedup",
  "check_drift",
  "find_related",
  "get_authoring_guide",
  "get_code_graph",
  "get_coverage",
  "get_feature_map",
  "get_file_imports",
  "get_page",
  "get_routing_map",
  "get_source",
  "get_workspace_discovery",
  "get_workspace_impact",
  "get_workspace_impact_detail",
  "get_workspace_map",
  "search_wiki",
] as const;

/** Opt-in reads add their input and output schemas only to enabled sessions. */
export const MCP_IMPACT_HINT_TOOL_NAMES = [
  "get_workspace_impact_expansion",
  "get_workspace_impact_hint",
] as const;

/**
 * Tools the read-only gate withholds. Direct authoring (`save_page`), explicit
 * revalidation, the shared CrossLink repair, the Feature map edit and the
 * Workspace map's Externals and Connections — there is deliberately no
 * `expand`: the caller is itself an Agent.
 */
const MCP_WRITE_TOOL_NAMES = [
  "edit_feature_map",
  "edit_workspace_connection",
  "edit_workspace_external",
  "repair_crosslink",
  "revalidate_page",
  "save_page",
  "start_workspace_discovery",
] as const;

export type McpToolName =
  | (typeof MCP_IMPACT_HINT_TOOL_NAMES)[number]
  | (typeof MCP_READ_TOOL_NAMES)[number]
  | (typeof MCP_WRITE_TOOL_NAMES)[number];

/**
 * Write tools only a direct-authority server registers. An Unattended run
 * never Revalidates and never edits the Feature map, so the unattended Live
 * endpoint drops `revalidate_page` and `edit_feature_map`; `save_page` stays,
 * refusing updates and taking creates. Discovery starts may incur model costs
 * and reserve a review slot, so only a direct endpoint can start them.
 */
const MCP_DIRECT_ONLY_TOOL_NAMES = [
  "edit_feature_map",
  "revalidate_page",
  "start_workspace_discovery",
] as const satisfies readonly (typeof MCP_WRITE_TOOL_NAMES)[number][];

/** Every tool the default (writable) server lists, in `tools/list` sort order. */
export const MCP_TOOL_NAMES: readonly McpToolName[] = [
  ...MCP_READ_TOOL_NAMES,
  ...MCP_WRITE_TOOL_NAMES,
].sort();

/**
 * Every tool a writable server running Unattended lists: the same
 * declarations minus the direct-only tools, in `tools/list` sort order.
 */
export const MCP_UNATTENDED_TOOL_NAMES: readonly McpToolName[] = MCP_TOOL_NAMES.filter(
  (name) => !(MCP_DIRECT_ONLY_TOOL_NAMES as readonly string[]).includes(name),
).sort();
