import { Transform } from "node:stream";

// Server-wide safety net with room for large Page updates. JSON escaping
// can roughly double quote- or backslash-heavy MDX before the envelope.
export const MAX_MCP_STDIO_FRAME_BYTES = 16 * 1024 * 1024;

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
