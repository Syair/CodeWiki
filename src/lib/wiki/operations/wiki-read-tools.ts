/**
 * The read tools every Agent-facing binding serves, declared once (ADR-0052:
 * "one shared operation set, bound per transport"): the Live endpoint
 * registers them as MCP tools, and Ask's API executor binds the same entries
 * as native tool definitions. Each entry is the tool's whole contract — its
 * name, the description an Agent reads, its input and output schemas with
 * their bounds, and the operation it runs on a resolved WikiTarget — so the
 * two Ask transports, and any external MCP client, cannot be told different
 * things about one tool or held to different limits.
 *
 * A binding adds only its glue: how the target is resolved, and how a result
 * or refusal is put on its wire.
 */

import { z } from "zod";
import { OperationError } from "@/lib/outcome";
import type { AgentAuthority } from "@/lib/wiki/publication/caller-authority";
import {
  capabilitySearchOp,
  findRelatedOp,
  getPageOp,
  getRoutingMapOp,
  QUERY_BOUNDS,
  searchWikiOp,
} from "./operations";
import { CHECKOUT_BEHIND_MEANING, NO_MAIN_CHECKOUT_FETCH } from "@/lib/wiki/placement/placement-summary";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { PageFreshnessSchema, PageRefSchema, RefStatusSchema } from "./wire-schemas";

/**
 * Why an Unattended endpoint routes an Agent to no Page-rewriting tool, in
 * one wording for every tool text that would otherwise name one (ADR-0059,
 * amending ADR-0041's tool mapping for unattended mode). It claims no create
 * either way, so it also holds on a read-only server, which lists no write
 * tool at all. It names the one write an Unattended run may still make to an
 * existing Page, `repair_crosslink`'s link fix (a carry, ADR-0059), so no
 * two tool texts contradict each other.
 */
export const UNATTENDED_NO_REWRITE =
  "this endpoint runs Unattended, so it cannot update or Revalidate an existing Page, save " +
  "for repair_crosslink's link fixes (ADR-0059)";

/** A result-count argument, bounded where every binding bounds it. */
export const limitSchema = z.number().int().min(1).max(QUERY_BOUNDS.limit).optional();

const relatedHitSchema = PageRefSchema.extend({ score: z.number() });

/**
 * get_page's description for a binding holding `authority`. It maps the
 * verdict's repair names onto the endpoint's tools (ADR-0041), and ADR-0059
 * amends that mapping for unattended mode: an Unattended endpoint lists no
 * `revalidate_page` and refuses every `save_page` update, so there the
 * rewriting repairs map to no tool and the Agent reports them instead.
 */
function getPageDescription(authority: AgentAuthority): string {
  const repairs =
    authority === "direct"
      ? "recommended uses the reader's repair names: on this endpoint refresh " +
        "and regenerate both mean rewriting the Page via save_page with its id, revalidate means revalidate_page, and " +
        "investigate means finding what the missing code became before repairing the citations; alternates lists the " +
        "other actions the verdict permits. "
      : `recommended uses the reader's repair names, and ${UNATTENDED_NO_REWRITE}: refresh, regenerate and ` +
        "revalidate map to no tool here, and investigate means finding what the missing code became; report the " +
        "recommendation, and what you found, instead of repairing the Page. alternates lists the other actions the " +
        "verdict permits. ";
  return (
    "Fetch one page's content by slug or immutable id, with its freshness: the same verdict the reader's banner shows " +
    "(state, headline, reason, recommended repair, Lag), the cited References whose code changed or is gone " +
    "(changed), any it could not compare (unchecked, not evidence of change), the Page's citation count and its Role. A Stale or Broken Page may describe code that has moved — " +
    "check its changed citations against the current source (get_source, where this endpoint exposes it) or qualify " +
    "what rests on them before relying on it. references: 0 means nothing on the Page is " +
    "drift-tracked; a Category cites nothing by design (ADR-0032), and an Area's roll-up is coarse (ADR-0048), so it " +
    "can read fresh while changed is non-empty. " +
    repairs +
    "When freshness.remedy is set, this checkout cannot judge the Page: " +
    "recommended is null (investigate for a Broken Page), alternates is empty, and refresh, regenerate and " +
    "revalidate map to no tool; stop and report remedy.instruction instead. Under remedy fetch-then-confirm the " +
    "Page holds evidence this code clone lacks (freshness.missing), and humanOnly lists the actions only a human " +
    "may take: an Agent cannot confirm missing evidence, so they map to no tool on any endpoint; hand the missing " +
    "values to a human, who fetches in the code repository's main checkout " +
    `(or ${NO_MAIN_CHECKOUT_FETCH}), as remedy.instruction says, and confirms in CodeWiki. ` +
    "Each citation in checkoutBehind was " +
    `${CHECKOUT_BEHIND_MEANING}. basis names the Trunk basis Lag was counted on (<ref>@<sha>), and ` +
    "basisFacts what qualifies it. When identityError is set, the code repository this endpoint reads is " +
    "not the one the wiki documents: every comparison is against the wrong code, so stop and report it. " +
    "Errors if no such page exists."
  );
}

/** One shared read tool: its contract, and the operation behind it. */
export type WikiReadTool<
  N extends string = string,
  I extends z.ZodRawShape = z.ZodRawShape,
  R = unknown,
> = {
  name: N;
  title: string;
  description: (authority: AgentAuthority) => string;
  input: I;
  /** The result's wire shape; absent where it is the routing map's own. */
  output?: z.ZodRawShape;
  run: (target: WikiTarget, args: z.infer<z.ZodObject<I>>) => Promise<R>;
};

/**
 * Declare one shared read tool. Its result is held to its output shape at
 * compile time, so a value the shape would refuse (a new enum value, a field
 * of another type) fails the build rather than the SDK's output check.
 */
function tool<
  const N extends string,
  I extends z.ZodRawShape,
  O extends z.ZodRawShape,
  R extends z.infer<z.ZodObject<O>>,
>(spec: WikiReadTool<N, I, R> & { output?: O }): WikiReadTool<N, I, R> {
  return spec;
}

export const searchWikiTool = tool({
  name: "search_wiki",
  title: "Search page bodies",
  description: () =>
    "Passage-level search over wiki page *prose* — the recall tool. " +
    "Returns each matching page's best passage with its enclosing " +
    "heading, so answers can quote real page text. Complements " +
    "find_related (title match) with body match. A whole question is " +
    "fine: passages containing every word rank first; when none does, " +
    "the best partial matches are returned and each lists the words it " +
    "is `missing` (empty on a full match). Then get_page to read a " +
    "promising page in full.",
  input: { query: z.string().min(1), limit: limitSchema },
  output: {
    hits: z.array(
      z.object({
        id: z.string().nullable(),
        slug: z.string(),
        pageTitle: z.string(),
        heading: z.string().nullable(),
        passage: z.string(),
        missing: z.array(z.string()),
      }),
    ),
  },
  run: async (target, { query, limit }) => ({ hits: await searchWikiOp(target, query, { limit }) }),
});

export const findRelatedTool = tool({
  name: "find_related",
  title: "Find related pages",
  description: () =>
    "Query→page text search over the wiki. Returns the pages whose titles best match the query (empty list when nothing is related).",
  input: { query: z.string().min(1), limit: limitSchema },
  output: { related: z.array(relatedHitSchema) },
  run: async (target, { query, limit }) => ({
    related: await findRelatedOp(target, query, { limit }),
  }),
});

export const capabilitySearchTool = tool({
  name: "capability_search",
  title: "Search reusable capabilities",
  description: () =>
    "Call this BEFORE writing any new function or helper: it checks whether " +
    "the capability already exists in this codebase. Searches agent-authored " +
    "descriptions of reusable functions by what the code *does* (e.g. " +
    '"sum cart prices"), so it finds matches even when the symbol is named ' +
    "differently — use intent words, not guessed symbol names. Each hit has a " +
    'status: "exported" = import and call it as-is; "internal" = it exists but ' +
    "is private — export that function and call it instead of rewriting the " +
    "logic. stale=true means the code changed since it was described — verify " +
    "with get_source before relying on it. driftState=unknown means the " +
    "anchor could not be verified — verify with get_source before relying on it. " +
    `checkoutBehind=true means the hit was ${CHECKOUT_BEHIND_MEANING}; get_page on its ` +
    "page names what to do first (freshness.remedy). " +
    "An empty result means no known " +
    "capability covers this; only then write a new function.",
  input: {
    query: z.string().min(1).describe("What the code should do, in plain words"),
    limit: limitSchema,
  },
  output: {
    capabilities: z.array(
      z.object({
        path: z.string(),
        symbol: z.string(),
        purpose: z.string(),
        status: z.enum(["exported", "internal"]),
        page: z.object({ slug: z.string(), title: z.string() }),
        score: z.number(),
        stale: z.boolean(),
        driftState: RefStatusSchema,
        verifiable: z.boolean(),
        checkoutBehind: z.boolean(),
      }),
    ),
  },
  run: async (target, { query, limit }) => ({
    capabilities: await capabilitySearchOp(target, query, { limit }),
  }),
});

export const getPageTool = tool({
  name: "get_page",
  title: "Get a wiki page",
  description: getPageDescription,
  input: { ref: z.string().min(1) },
  output: {
    slug: z.string(),
    id: z.string().nullable(),
    title: z.string(),
    type: z.string(),
    purpose: z.string(),
    body: z.string(),
    freshness: PageFreshnessSchema,
  },
  run: async (target, { ref }) => {
    const page = await getPageOp(target, ref, { freshness: true });
    if (!page?.freshness) {
      throw new OperationError("not-found", `No page with slug or id "${ref}".`);
    }
    const { slug, id, title, type, purpose, body, freshness } = page;
    return { slug, id, title, type, purpose, body, freshness };
  },
});

export const getRoutingMapTool = tool({
  name: "get_routing_map",
  title: "Get the routing map",
  description: () =>
    "Return the wiki's navigation contract as JSON — pages (id, title, type), the forest (parent), the code files each page cites, and its capabilities. Slimmed for the wire (no drift hashes or reverse index); use get_source for code→pages lookups. A tool mirror of the codewiki://routing-map resource.",
  input: {
    limit: limitSchema,
    offset: z.number().int().min(0).max(QUERY_BOUNDS.offset).optional(),
    filter: z.string().max(QUERY_BOUNDS.filter).optional(),
  },
  run: (target, { limit, offset, filter }) => getRoutingMapOp(target, { limit, offset, filter }),
});

/** Every shared read tool, in the order a binding lists them. */
export const WIKI_READ_TOOLS = [
  searchWikiTool,
  getPageTool,
  findRelatedTool,
  getRoutingMapTool,
  capabilitySearchTool,
] as const;
