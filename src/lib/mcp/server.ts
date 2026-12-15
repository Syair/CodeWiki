/**
 * The CodeWiki live endpoint as an MCP server.
 *
 * A thin adapter: it registers the read **Resources** (`codewiki://routing-map`,
 * `codewiki://page/{slug}`, `codewiki://authoring-guide`) and the **Tools**
 * enumerated in `tool-names.ts` — wiki reads (routing map, pages, source
 * windows, related/body/capability search, the import graph), health reads
 * (dedup precheck, coverage, drift), Workspace map and impact reads, and the writes
 * (`save_page`, `revalidate_page`, `repair_crosslink`, `edit_feature_map` and
 * the Workspace map's Externals and Connections) that `CODEWIKI_MCP_READONLY`
 * withholds — over the transport-neutral operations in `lib/wiki/operations/operations.ts`
 * (the shared read tools declared in `lib/wiki/operations/wiki-read-tools.ts`), resolving
 * each call's WikiTarget through the agent adapter and mapping results onto
 * MCP content. There is no `expand` here: the caller
 * is itself an agent, so CodeWiki never spawns a nested Agent on its behalf —
 * the write operation is Direct authoring via `save_page`, and no
 * `CODEWIKI_AGENT` is required.
 *
 * Result convention: tools return `structuredContent` (validated
 * against a declared output schema — the caller's contract) plus a short text
 * summary. `isError` is reserved for "could not complete" (a missing target,
 * a missing git HEAD, an unknown page id); expected outcomes the caller
 * should branch on — `created`, `updated`, `duplicate`, `invalid`, `busy`,
 * `forbidden` — are normal results carrying a `status` field.
 *
 * Authority: the server holds direct authority for the Agent that
 * spawns it, or runs Unattended (`authority.ts`); it never holds human
 * authority. Unattended, it drops `revalidate_page` and refuses `save_page`
 * updates; creates remain, and every tool description, summary and the
 * authoring guide word their advice for it.
 *
 * Constructing the server has no side effects (no stdio, no scans), so it can be
 * driven from an in-memory transport in tests. `main.ts` wires the stdio
 * transport for the published bin.
 */

import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildAuthoringGuide } from "@/lib/wiki/generation/authoring-guide";
import { OperationError } from "@/lib/outcome";
import { FLAG_SPELLINGS, readEnvFlag, readFailClosedEnv } from "@/lib/util/fail-closed-env";
import { z } from "zod";
import { getPageOp, getRoutingMapOp, listPageSlugs } from "@/lib/wiki/operations/operations";
import { getRoutingMapTool } from "@/lib/wiki/operations/wiki-read-tools";
import { resolveAgentWikiTarget } from "@/lib/wiki/store/target";
import { registerReadTools } from "@/lib/mcp/tools/read-tools";
import { registerHealthTools } from "@/lib/mcp/tools/health-tools";
import { registerWriteTools } from "@/lib/mcp/tools/write-tools";
import { registerWorkspaceMapReadTool, registerWorkspaceMapWriteTools } from "@/lib/mcp/tools/workspace-map-tools";
import { registerWorkspaceDiscoveryTools } from "@/lib/mcp/tools/workspace-discovery-tools";
import { registerWorkspaceImpactTools } from "@/lib/mcp/tools/workspace-impact-tools";
import { parseMcpAuthorityEnv, type McpAuthority } from "@/lib/mcp/authority";
import { serverInstructions } from "@/lib/mcp/instructions";
// A named import, so the bundlers inline this one field of package.json, not
// the whole manifest: the handshake reports the version that was published.
import { version as packageVersion } from "../../../package.json";

const SERVER_NAME = "codewiki";
const SERVER_VERSION: string = packageVersion;

/** The resource's query, held to the bounds its tool mirror declares. */
const RoutingMapQuery = z.object(getRoutingMapTool.input);

async function readRoutingMapResource(uri: URL) {
  const raw: Record<string, unknown> = {};
  for (const [name, value] of uri.searchParams) {
    // A query string carries only text: a whole decimal is read as the number
    // it spells, anything else stays text for the schema to refuse.
    raw[name] = name !== "filter" && /^\d+$/.test(value) ? Number(value) : value;
  }
  const query = RoutingMapQuery.safeParse(raw);
  if (!query.success) {
    throw new OperationError("bad-request", `Invalid routing-map query: ${z.prettifyError(query.error)}`);
  }
  const map = await getRoutingMapOp(await resolveAgentWikiTarget(undefined), query.data);
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(map, null, 2),
      },
    ],
  };
}

/**
 * Parse `CODEWIKI_MCP_READONLY`.
 *
 * `Boolean(env)` was wrong in the one direction that matters: `=0`, `=false`
 * and `=off` are the shapes a user writes to *disable* a flag, and every one
 * of them is a non-empty string. So the affirmative and negative spellings are
 * both enumerated, and anything unrecognized **enables** read-only, failing
 * closed like every gate read from the environment (`readFailClosedEnv`).
 */
export function parseReadOnlyEnv(
  raw: string | undefined,
  warn: (message: string) => void = (message) => console.warn(message),
): boolean {
  return readFailClosedEnv(
    "CODEWIKI_MCP_READONLY",
    raw,
    {
      accepts: FLAG_SPELLINGS,
      unset: false,
      closed: { value: true, means: "treating it as read-only" },
    },
    warn,
  );
}

export function createCodewikiMcpServer(
  opts: { readOnly?: boolean; authority?: McpAuthority } = {},
): McpServer {
  const readOnly =
    opts.readOnly ?? parseReadOnlyEnv(process.env.CODEWIKI_MCP_READONLY);
  // Fails closed both ways: an untyped caller's authority that is
  // not exactly "direct" (`human` included) runs Unattended, and the env
  // default is Unattended under CI. Every in-process construction outside
  // main.ts should pass it, since CI=true would otherwise decide it.
  const authority: McpAuthority =
    opts.authority === undefined
      ? parseMcpAuthorityEnv(process.env.CODEWIKI_MCP_AUTHORITY, process.env.CI)
      : opts.authority === "direct"
        ? "direct"
        : "unattended";

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: serverInstructions(authority, readOnly) },
  );

  // ---- Resources (primary read surface) -------------------------------

  server.registerResource(
    "routing-map",
    "codewiki://routing-map",
    {
      title: "Routing map",
      description:
        "The wiki's navigation contract — every page's id, title, type, forest position (parent), the code files it cites, and its reusable capabilities. Slimmed for the wire (no drift hashes or reverse index); for code→pages lookups use get_source.",
      mimeType: "application/json",
    },
    readRoutingMapResource,
  );

  // The legacy static URI above remains valid and returns the first bounded
  // page.  Query-bearing reads expose continuation without putting the entire
  // map on the wire: `codewiki://routing-map?limit=25&offset=25&filter=auth`.
  server.registerResource(
    "routing-map-page",
    new ResourceTemplate("codewiki://routing-map?limit={limit}&offset={offset}", {
      list: undefined,
    }),
    {
      title: "Routing map page",
      description:
        "A bounded, optionally filtered page of the routing map. Follow pagination.nextOffset until hasMore is false.",
      mimeType: "application/json",
    },
    readRoutingMapResource,
  );

  server.registerResource(
    "routing-map-filter",
    new ResourceTemplate("codewiki://routing-map?filter={filter}", {
      list: undefined,
    }),
    {
      title: "Filtered routing map",
      description: "A bounded filtered routing-map page.",
      mimeType: "application/json",
    },
    readRoutingMapResource,
  );

  server.registerResource(
    "routing-map-page-filter",
    new ResourceTemplate(
      "codewiki://routing-map?limit={limit}&offset={offset}&filter={filter}",
      { list: undefined },
    ),
    {
      title: "Filtered routing map page",
      description: "A bounded, filtered continuation page of the routing map.",
      mimeType: "application/json",
    },
    readRoutingMapResource,
  );

  for (const [name, template] of [
    ["routing-map-limit", "codewiki://routing-map?limit={limit}"],
    ["routing-map-offset", "codewiki://routing-map?offset={offset}"],
  ] as const) {
    server.registerResource(
      name,
      new ResourceTemplate(template, { list: undefined }),
      {
        title: "Routing map page",
        description: "A bounded routing-map continuation.",
        mimeType: "application/json",
      },
      readRoutingMapResource,
    );
  }

  server.registerResource(
    "authoring-guide",
    "codewiki://authoring-guide",
    {
      title: "Authoring guide",
      description:
        "The Direct-authoring contract: workflow, page types, " +
        "title rule, citation model, component vocabulary, Capability " +
        "judgment, content guidance, and when to record a Workspace's " +
        "Externals and Connections. Read before your first save_page.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "text/markdown", text: buildAuthoringGuide(authority) },
      ],
    }),
  );

  server.registerResource(
    "page",
    new ResourceTemplate("codewiki://page/{slug}", {
      list: async () => {
        const slugs = await listPageSlugs(await resolveAgentWikiTarget(undefined));
        return {
          resources: slugs.map((slug) => ({
            name: slug,
            uri: `codewiki://page/${slug}`,
            mimeType: "text/markdown",
          })),
        };
      },
    }),
    {
      title: "Wiki page",
      description: "A single wiki page's MDX body, by slug.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const slug = String(variables.slug);
      const page = await getPageOp(await resolveAgentWikiTarget(undefined), slug);
      if (!page) throw new OperationError("not-found", `No page with slug "${slug}".`);
      return {
        contents: [
          { uri: uri.href, mimeType: "text/markdown", text: page.body },
        ],
      };
    },
  );

  // ---- Tools ----------------------------------------------------------

  // Read-only means the wiki dir is untouched, not merely that the write tools
  // are missing: the import-graph ops persist their derived cache under
  // `<wikiDir>/.cache/` as a side effect of reading. `persistCache: false`
  // computes the same graph in memory and never writes it (COD read-only gate).
  const policy = { persistCache: !readOnly } as const;
  // Every surface that would send an Agent to a write tool words it for this
  // authority (unattended mode amends the tool mapping): an Unattended Agent is
  // told to report what it would otherwise rewrite or Revalidate, never pointed
  // at a tool it lacks or that would refuse it.
  registerReadTools(server, policy, { authority });
  registerHealthTools(server, policy, { authority });
  registerWorkspaceMapReadTool(server);
  const impactHints = readEnvFlag("CODEWIKI_MCP_IMPACT_HINTS", process.env.CODEWIKI_MCP_IMPACT_HINTS, false);
  registerWorkspaceImpactTools(server, impactHints);
  registerWorkspaceDiscoveryTools(server, !readOnly && authority === "direct");
  if (!readOnly) {
    registerWriteTools(server, { authority });
    // Every Agent write to the Workspace map waits for a person's approval in
    // the app, so an Unattended endpoint keeps them as a direct one does.
    registerWorkspaceMapWriteTools(server);
  }

  return server;
}
