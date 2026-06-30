import { createCliAgent, detectAgents } from "@/lib/agents";
import { generatePage, type GenEvent } from "@/lib/wiki/generate-page";
import { PAGE_TYPES, PROVENANCE, type PageType, type Provenance } from "@/lib/wiki/schema";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { isValidSlug, readPage } from "@/lib/wiki/read";
import { compilePage } from "@/lib/wiki/render";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  topic?: string;
  type?: PageType;
  /**
   * Optional target codebase. Defaults to the current project per the
   * registry. Production sets this from the CodeWiki shim's CODEWIKI_TARGET.
   */
  cwd?: string;
  /**
   * Regen-in-place. When set, skip slug resolution, overwrite the existing
   * page. Topic may be omitted — falls back to the existing frontmatter
   * title so the agent has a topic seed.
   */
  overwriteSlug?: string;
  /** Provenance to stamp (ADR-0014). Defaults to "outline" when omitted. */
  provenance?: Provenance;
  /** Forest parent's page id (ADR-0013) for selection/agent expansion. */
  parent?: string;
};

function sse(event: GenEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  if (!body.agentId || typeof body.agentId !== "string") {
    return new Response("Missing agentId", { status: 400 });
  }
  if (body.type && !PAGE_TYPES.includes(body.type)) {
    return new Response(`Unknown type "${body.type}"`, { status: 400 });
  }
  if (body.provenance && !PROVENANCE.includes(body.provenance)) {
    return new Response(`Unknown provenance "${body.provenance}"`, { status: 400 });
  }
  if (body.overwriteSlug && !isValidSlug(body.overwriteSlug)) {
    return new Response(`Invalid overwriteSlug "${body.overwriteSlug}"`, {
      status: 400,
    });
  }

  const agent = detectAgents().find((a) => a.id === body.agentId);
  if (!agent) return new Response(`Unknown agentId`, { status: 404 });
  if (!agent.available) {
    return new Response(`Agent "${agent.id}" not on PATH`, { status: 409 });
  }

  const { cwd, wikiDir } = await resolveAppWikiTarget({ cwd: body.cwd });

  let topic = body.topic?.trim();
  let type: PageType | undefined = body.type;

  if (body.overwriteSlug) {
    const raw = await readPage(body.overwriteSlug, wikiDir);
    if (!raw) {
      return new Response(
        `Page "${body.overwriteSlug}" not found at ${cwd}`,
        { status: 404 },
      );
    }
    const { frontmatter } = await compilePage(raw.source);
    if (!topic) topic = frontmatter.title;
    if (!type) type = frontmatter.type;
  }

  if (!topic) {
    return new Response("Missing topic", { status: 400 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const emit = (event: GenEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(sse(event)));
        } catch {
          // ignore — stream is closing
        }
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      const abort = new AbortController();
      const onClose = () => abort.abort();
      req.signal.addEventListener("abort", onClose, { once: true });

      try {
        await generatePage({
          agent: createCliAgent(agent),
          topic: topic!,
          type,
          cwd,
          wikiDir,
          overwriteSlug: body.overwriteSlug,
          provenance: body.provenance,
          parent: body.parent,
          // Auto-file ad-hoc pages into the forest (ADR-0015): only when the
          // caller named no explicit parent and this isn't a regen. The
          // selection/expand path passes `parent`, so it opts out here.
          autoFileParent: body.parent === undefined && !body.overwriteSlug,
          abortSignal: abort.signal,
          onEvent: emit,
        });
      } catch (err) {
        emit({
          kind: "error",
          phase: "exception",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        req.signal.removeEventListener("abort", onClose);
        finish();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
