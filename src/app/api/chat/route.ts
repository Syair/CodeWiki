import { detectAgents, invokeAgent } from "@/lib/agents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ChatBody = {
  agentId: string;
  prompt: string;
  cwd?: string;
};

function sseEvent(kind: string, data: unknown): string {
  return `data: ${JSON.stringify({ kind, ...(typeof data === "object" && data !== null ? data : { value: data }) })}\n\n`;
}

export async function POST(req: Request) {
  let body: ChatBody;
  try {
    body = (await req.json()) as ChatBody;
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }

  if (!body.agentId || typeof body.agentId !== "string") {
    return new Response("Missing agentId", { status: 400 });
  }
  if (!body.prompt || typeof body.prompt !== "string") {
    return new Response("Missing prompt", { status: 400 });
  }

  const agent = detectAgents().find((a) => a.id === body.agentId);
  if (!agent) {
    return new Response(`Unknown agentId "${body.agentId}"`, { status: 404 });
  }
  if (!agent.available) {
    return new Response(
      `Agent "${agent.id}" is not available on PATH`,
      { status: 409 },
    );
  }

  const child = invokeAgent(agent, body.prompt, { cwd: body.cwd });
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const safeEnqueue = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          // Stream may already be closing.
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      safeEnqueue(
        sseEvent("start", {
          agentId: agent.id,
          binary: agent.binary,
          path: agent.path,
          version: agent.version,
        }),
      );

      child.stdout.on("data", (chunk: Buffer) => {
        safeEnqueue(sseEvent("stdout", { data: chunk.toString("utf8") }));
      });
      child.stderr.on("data", (chunk: Buffer) => {
        safeEnqueue(sseEvent("stderr", { data: chunk.toString("utf8") }));
      });
      child.on("error", (err: Error) => {
        safeEnqueue(sseEvent("error", { message: err.message }));
        safeClose();
      });
      child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
        safeEnqueue(sseEvent("exit", { code, signal }));
        safeClose();
      });

      // Kill the child if the client disconnects.
      const onAbort = () => {
        if (!child.killed) child.kill("SIGTERM");
      };
      req.signal.addEventListener("abort", onAbort);
    },
    cancel() {
      if (!child.killed) child.kill("SIGTERM");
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
