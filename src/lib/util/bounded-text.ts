export class BoundedTextError extends Error {
  constructor(readonly reason: "size" | "encoding") {
    super(reason === "size" ? "Input exceeds the byte limit." : "Input is not valid UTF-8.");
  }
}

/** Bound bytes before decoding and unblock a pending read when its caller stops. */
export async function readBoundedText(
  stream: { getReader: () => Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock"> },
  limit: number, signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let bytes = new Uint8Array(Math.min(limit, 4096));
  let size = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const nextSize = size + value.byteLength;
      if (nextSize > limit) throw new BoundedTextError("size");
      if (nextSize > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(nextSize, bytes.length * 2)));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      bytes.set(value, size);
      size = nextSize;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
    } catch {
      throw new BoundedTextError("encoding");
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
