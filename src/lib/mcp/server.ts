/**
 * The CodeWiki live endpoint as an MCP server (ADR-0020, ADR-0027).
 *
 * A thin adapter: it registers the read **Resources** (`codewiki://routing-map`,
 * `codewiki://page/{slug}`, `codewiki://authoring-guide`) and the **Tools**
 * enumerated in `tool-names.ts` — wiki reads (routing map, pages, source
 * windows, related/body/capability search, the import graph), health reads
 * (dedup precheck, coverage, drift), and the writes (`save_page`,
 * `revalidate_page`, `repair_crosslink`) that `CODEWIKI_MCP_READONLY`
 * withholds — over the transport-neutral operations in `lib/wiki/operations/operations.ts`
 * (the shared read tools declared in `lib/wiki/operations/wiki-read-tools.ts`), resolving
 * each call's WikiTarget through the agent adapter and mapping results onto
 * MCP content. There is no `expand` here (ADR-0027): the caller
 * is itself an agent, so CodeWiki never spawns a nested Agent on its behalf —
 * the write operation is Direct authoring via `save_page`, and no
 * `CODEWIKI_AGENT` is required.
 *
 * Result convention (ADR-0020): tools return `structuredContent` (validated
 * against a declared output schema — the caller's contract) plus a short text
 * summary. `isError` is reserved for "could not complete" (a missing target,
 * a missing git HEAD, an unknown page id); expected outcomes the caller
 * should branch on — `created`, `updated`, `duplicate`, `invalid`, `busy`,
 * `forbidden` — are normal results carrying a `status` field.
 *
 * Authority (ADR-0059): the server holds direct authority for the Agent that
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
import { readFailClosedEnv } from "@/lib/util/fail-closed-env";
import {
  getPageOp,
  getRoutingMapOp,
  listPageSlugs,
  QUERY_BOUNDS,
} from "@/lib/wiki/operations/operations";
import { callTarget } from "@/lib/mcp/tool-registration";
import { registerReadTools } from "@/lib/mcp/tools/read-tools";
import { registerHealthTools } from "@/lib/mcp/tools/health-tools";
import { registerWriteTools } from "@/lib/mcp/tools/write-tools";
import { parseMcpAuthorityEnv, type McpAuthority } from "@/lib/mcp/authority";
// A named import, so the bundlers inline this one field of package.json, not
// the whole manifest: the handshake reports the version that was published.
import { version as packageVersion } from "../../../package.json";

const SERVER_NAME = "codewiki";
const SERVER_VERSION: string = packageVersion;

async function readRoutingMapResource(uri: URL) {
  const query = uri.searchParams;
  const parseIntParam = (
    name: string,
    min: number,
    max: number,
  ): number | undefined => {
    const raw = query.get(name);
    if (raw === null) return undefined;
    if (!/^\d+$/.test(raw)) {
      throw new OperationError("bad-request", `${name} must be an integer between ${min} and ${max}`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new OperationError("bad-request", `${name} must be an integer between ${min} and ${max}`);
    }
    return value;
  };
  const limit = parseIntParam("limit", 1, QUERY_BOUNDS.limit);
  const offset = parseIntParam("offset", 0, QUERY_BOUNDS.offset);
  const filter = query.get("filter") ?? undefined;
  if (filter !== undefined && filter.length > QUERY_BOUNDS.filter) {
    throw new OperationError(
      "bad-request",
      `filter must be at most ${QUERY_BOUNDS.filter} characters`,
    );
  }
  const map = await getRoutingMapOp(await callTarget(undefined), { limit, offset, filter });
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
      accepts: { "1": true, true: true, yes: true, on: true, "0": false, false: false, no: false, off: false },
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
  // Fails closed both ways (ADR-0059): an untyped caller's authority that is
  // not exactly "direct" (`human` included) runs Unattended, and the env
  // default is Unattended under CI. Every in-process construction outside
  // main.ts should pass it, since CI=true would otherwise decide it.
  const authority: McpAuthority =
    opts.authority === undefined
      ? parseMcpAuthorityEnv(process.env.CODEWIKI_MCP_AUTHORITY, process.env.CI)
      : opts.authority === "direct"
        ? "direct"
        : "unattended";

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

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
        "The Direct-authoring contract (ADR-0027): workflow, page types, " +
        "title rule, citation model, component vocabulary, Capability " +
        "judgment, and content guidance. Read before your first save_page.",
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
        const slugs = await listPageSlugs(await callTarget(undefined));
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
      const page = await getPageOp(await callTarget(undefined), slug);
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
  // authority (ADR-0059 amends ADR-0041's tool mapping for unattended mode):
  // an Unattended Agent is told to report what it would otherwise rewrite or
  // Revalidate, never pointed at a tool it lacks or that would refuse it.
  registerReadTools(server, policy, { authority });
  registerHealthTools(server, policy, { authority });
  if (!readOnly) registerWriteTools(server, { authority });

  return server;
}
