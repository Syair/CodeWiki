import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { BoundedTextError, readBoundedText } from "@/lib/util/bounded-text";
import { IMPACT_INPUT_TIMEOUT_MS } from "@/lib/wiki/operations/workspace-impact-ops";
import { CliError, EXIT, type CliIo } from "./io";

export async function readImpactInput(file: string, bytes: number, io: CliIo, caller?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(IMPACT_INPUT_TIMEOUT_MS);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  const read = (stream: Readable) => readBoundedText(Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }), bytes, signal);
  try {
    signal.throwIfAborted();
    if (file === "-") {
      if (!io.stdin) throw new CliError("Standard input is unavailable.", EXIT.usage);
      return await read(io.stdin);
    }
    const handle = await open(resolve(io.cwd, file), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      signal.throwIfAborted();
      if (!stat.isFile()) throw new CliError("Expected a regular input file or standard input.", EXIT.usage);
      if (stat.size > bytes) throw new BoundedTextError("size");
      return await read(handle.createReadStream({ autoClose: false }));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (signal.aborted) throw new CliError("Input cancelled or timed out.", EXIT.refused);
    if (error instanceof CliError) throw error;
    if (error instanceof BoundedTextError) throw new CliError(error.message, EXIT.usage);
    throw new CliError("Could not read the input file or standard input.", EXIT.usage);
  }
}

// Windows PowerShell can mark what it pipes with a byte-order mark, and a
// PowerShell started by another program was seen to write two (COD-324).
export function parseImpactJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF+/, "")) as unknown;
  } catch {
    throw new CliError("Expected valid JSON input.", EXIT.usage);
  }
}
