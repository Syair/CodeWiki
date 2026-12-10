import { Transform } from "node:stream";
import { MAX_IMPACT_REQUEST_BYTES } from "@/lib/wiki/operations/workspace-impact-ops";

// Leave room for the JSON-RPC envelope above the largest impact JSON body.
// The bundled save_page regression also sends a valid one-MiB example.
export const MAX_MCP_STDIO_FRAME_BYTES = MAX_IMPACT_REQUEST_BYTES + 4096;

/** Count bytes before the SDK buffers a line or decodes its JSON. */
export function boundedStdioInput(): Transform {
  let pending = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline === -1 ? chunk.length : newline;
        pending += end - start;
        if (pending > MAX_MCP_STDIO_FRAME_BYTES) {
          done(new Error(`stdio frame exceeds ${MAX_MCP_STDIO_FRAME_BYTES} bytes`));
          return;
        }
        if (newline === -1) break;
        pending = 0;
        start = end + 1;
      }
      done(null, chunk);
    },
  });
}
