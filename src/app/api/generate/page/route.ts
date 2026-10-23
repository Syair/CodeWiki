import { generatePage, type GenEvent } from "@/lib/wiki/generate/generate-page";
import { regeneratePage } from "@/lib/wiki/generate/regenerate-page";
import { resolveGenerationTarget } from "@/app/api/generate/target";
import { handle } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function sse(event: GenEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * Streaming generation: the run's lifetime is the request's lifetime, so a
 * disconnect stops the agent. Callers that need the run to survive navigation
 * start it through `/api/generate/run` instead (COD-195).
 */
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
    const { agent, cwd, wikiDir, target, authority, confirmation } =
      await resolveGenerationTarget(req);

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
            topic: target.topic,
            type: target.type,
            cwd,
            wikiDir,
            authority,
            provenance: target.provenance ?? undefined,
            parent: target.parent,
            abortSignal: abort.signal,
            onEvent: emit,
            // To both operations: a create refuses a confirmation itself
            // (ADR-0059), so one past the target's check is refused, never
            // ignored.
            ...(confirmation ? { confirmation } : {}),
          };
          // Two operations, chosen here rather than by a flag inside one
          // (COD-174): naming a slug is a request to replace that Page, and
          // fresh generation has no way to reach it.
          await (target.overwriteSlug
            ? regeneratePage({
                ...shared,
                slug: target.overwriteSlug,
                reformat: target.reformat,
              })
            : generatePage({
                ...shared,
                // Auto-file ad-hoc pages into the forest (ADR-0015): only when
                // the caller named no explicit parent. The selection/expand
                // path passes `parent`, so it opts out here.
                autoFileParent: target.parent === undefined,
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
