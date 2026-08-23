import { generatePage, type GenEvent } from "@/lib/wiki/generate-page";
import { regeneratePage } from "@/lib/wiki/regenerate-page";
import { PAGE_TYPES, PROVENANCE, type PageType, type Provenance } from "@/lib/wiki/schema";
import { isValidSlug, parseFrontmatterScalars, readPage } from "@/lib/wiki/read";
import { compilePage } from "@/lib/wiki/render";
import { handle, HttpError, parseJson, requireAgent, requireProjectTarget } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  agentId: string;
  /** Optional `--model` selection for the agent CLI (validated server-side). */
  model?: string;
  effort?: string;
  topic?: string;
  type?: PageType;
  /**
   * Optional target codebase. Defaults to the current project per the
   * registry. Must name a *registered* project — it is where the agent is
   * spawned and where the page is written — so an unknown path is a 409.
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
  parent?: string | null;
  /**
   * Format repair for a malformed page (requires overwriteSlug). The page may
   * not compile — that's the point — so topic/type fall back to a lenient
   * scalar parse instead of the strict compile the regen path uses.
   */
  reformat?: boolean;
};

function sse(event: GenEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export async function POST(req: Request) {
  // Bind cancellation *before the first await*. `start()` below runs when the
  // ReadableStream is constructed — after the body parse, the page read and (on
  // the regen path) a full MDX compile — and `addEventListener("abort", …)`
  // never fires on a signal that already aborted. A listener installed inside
  // `start()` therefore misses a client that disconnected during that window,
  // and the agent runs to completion and writes the page for a request nobody
  // is listening to.
  const abort = new AbortController();
  const onClose = () => abort.abort();
  if (req.signal.aborted) abort.abort();
  else req.signal.addEventListener("abort", onClose, { once: true });

  return handle(async () => {
    const body = await parseJson<Body>(req);
    if (!body.agentId || typeof body.agentId !== "string") {
      throw new HttpError(400, "Missing agentId");
    }
    if (body.type && !PAGE_TYPES.includes(body.type)) {
      throw new HttpError(400, `Unknown type "${body.type}"`);
    }
    if (body.provenance && !PROVENANCE.includes(body.provenance)) {
      throw new HttpError(400, `Unknown provenance "${body.provenance}"`);
    }
    if (
      body.parent !== undefined &&
      body.parent !== null &&
      typeof body.parent !== "string"
    ) {
      throw new HttpError(400, "Parent must be a Page id or null");
    }
    if (body.overwriteSlug && !isValidSlug(body.overwriteSlug)) {
      throw new HttpError(400, `Invalid overwriteSlug "${body.overwriteSlug}"`);
    }
    if (body.reformat && !body.overwriteSlug) {
      throw new HttpError(400, "reformat requires overwriteSlug");
    }

    const agent = await requireAgent(body.agentId, body.model, body.effort);

    const { cwd, wikiDir } = await requireProjectTarget({ cwd: body.cwd });

    let topic = body.topic?.trim();
    let type: PageType | undefined = body.type;

    if (body.overwriteSlug) {
      const raw = await readPage(body.overwriteSlug, wikiDir);
      if (!raw) {
        throw new HttpError(404, `Page "${body.overwriteSlug}" not found at ${cwd}`);
      }
      if (body.reformat) {
        // A malformed page won't compile; salvage topic/type leniently.
        const scalars = parseFrontmatterScalars(raw.source);
        if (!topic) topic = scalars.title || body.overwriteSlug;
        if (!type && PAGE_TYPES.includes(scalars.type as PageType)) {
          type = scalars.type as PageType;
        }
      } else {
        const { frontmatter } = await compilePage(raw.source);
        if (!topic) topic = frontmatter.title;
        if (!type) type = frontmatter.type;
      }
    }

    if (!topic) {
      throw new HttpError(400, "Missing topic");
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

        // The request may already be gone (see the controller bound above);
        // don't spawn an agent for it.
        if (abort.signal.aborted) {
          finish();
          return;
        }

        try {
          const shared = {
            agent,
            topic: topic!,
            type,
            cwd,
            wikiDir,
            provenance: body.provenance,
            parent: body.parent,
            abortSignal: abort.signal,
            onEvent: emit,
          };
          // Two operations, chosen here rather than by a flag inside one
          // (COD-174): naming a slug is a request to replace that Page, and
          // fresh generation has no way to reach it.
          await (body.overwriteSlug
            ? regeneratePage({
                ...shared,
                slug: body.overwriteSlug,
                reformat: body.reformat,
              })
            : generatePage({
                ...shared,
                // Auto-file ad-hoc pages into the forest (ADR-0015): only when
                // the caller named no explicit parent. The selection/expand
                // path passes `parent`, so it opts out here.
                autoFileParent: body.parent === undefined,
              }));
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
      // The consumer gave up on the stream: stop the agent rather than let it
      // finish and write.
      cancel() {
        abort.abort();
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
  });
}
