import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sourceFingerprint } from "@/lib/code/hash";
import { MAX_CITED_FILE_BYTES, sliceLines } from "@/lib/code/read-source";
import { defaultSymbolResolver } from "@/lib/code/symbol-index";
import { langForPath } from "@/lib/code/treesitter";
import { normalizeRepositoryPath, resolveContainedPath } from "@/lib/repository-path";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";

export const SOURCE_READ_BYTES = 16 * 1024 * 1024;
export const RESULT_CODE_CHARS = 1_600;

export type SourceGap = "unsafe-source" | "changed-source" | "unavailable-source" | "source-read-limit" | "observation-outside-excerpt";
type SourceFailure = { ok: false; reason: SourceGap };
export type SealedRange = { code: string; truncated: boolean };
type ObservationSpan = { start: number; end: number };
type SourceFile = { ok: true; text: string; fingerprint: string } | SourceFailure;

const unavailable = (reason: SourceGap): SourceFailure => ({ ok: false, reason });
const sameEntry = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: BigIntStats, b: BigIntStats) =>
  sameEntry(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

function lineStart(text: string, line: number): number {
  let start = 0;
  for (let current = 1; current < line; current++) {
    start = text.indexOf("\n", start) + 1;
    if (start === 0) return -1;
  }
  return start;
}

// Paths from the collector still need an exact spelling at this boundary.
export function isExactSourcePath(path: string): boolean {
  return normalizeRepositoryPath(path) === path && path.split("/").every((part) =>
    !/[:<>|?*"\x00-\x1f]|[. ]$/u.test(part) &&
    !/^(?:CON|NUL|PRN|AUX|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)/iu.test(part));
}

async function pathEntries(root: string, path: string, signal: AbortSignal) {
  let target = root;
  const parts = ["", ...path.split("/")];
  const entries: BigIntStats[] = [];
  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted();
    target = join(target, part);
    const entry = await lstat(target, { bigint: true });
    signal.throwIfAborted();
    const isFile = index === parts.length - 1;
    if (entry.isSymbolicLink() || !(isFile ? entry.isFile() : entry.isDirectory())) return null;
    entries.push(entry);
  }
  return entries;
}

/** Tool execution holds sealed excerpts, never this reader. */
export function createSourceSealer(signal: AbortSignal, limit = SOURCE_READ_BYTES) {
  const files = new Map<string, SourceFile>();
  let remaining = limit;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  async function read(root: string, path: string, expected: string): Promise<SourceFile> {
    if (!isExactSourcePath(path) || root !== resolve(root)) return unavailable("unsafe-source");
    if (remaining === 0) return unavailable("source-read-limit");
    try {
      const before = await pathEntries(root, path, signal);
      if (!before) return unavailable("unsafe-source");
      const canonicalRoot = await realpath(root);
      signal.throwIfAborted();
      if (canonicalRoot !== root) return unavailable("unsafe-source");
      const target = await resolveContainedPath(root, path, { lexical: "repository", realRoot: canonicalRoot });
      signal.throwIfAborted();
      if (!target.ok) return unavailable(target.reason === "io-error" ? "unavailable-source" : "unsafe-source");
      if (target.canonicalPath !== path || target.real !== resolve(root, path)) return unavailable("unsafe-source");

      // O_NOFOLLOW covers a last-component swap on platforms that support it.
      // Compare the opened file and every component again before accepting bytes.
      const handle = await open(target.real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        signal.throwIfAborted();
        const opened = await handle.stat({ bigint: true });
        signal.throwIfAborted();
        if (!opened.isFile() || !sameFile(before.at(-1)!, opened)) return unavailable("changed-source");
        if (opened.size > MAX_CITED_FILE_BYTES) return unavailable("source-read-limit");
        const capacity = Math.min(MAX_CITED_FILE_BYTES + 1, remaining, Number(opened.size) + 1);
        if (opened.size > capacity) return unavailable("source-read-limit");

        const buffer = Buffer.allocUnsafe(capacity);
        let length = 0;
        while (length < capacity) {
          const { bytesRead } = await handle.read(buffer, length, capacity - length, length);
          remaining -= bytesRead;
          signal.throwIfAborted();
          if (!bytesRead) break;
          length += bytesRead;
        }
        const afterFile = await handle.stat({ bigint: true });
        const after = await pathEntries(root, path, signal);
        const afterRoot = await realpath(root);
        signal.throwIfAborted();
        if (!after || afterRoot !== canonicalRoot || !after.every((entry, i) => sameEntry(entry, before[i]!)) ||
            !sameFile(opened, afterFile) || !sameFile(opened, after.at(-1)!) || BigInt(length) !== opened.size) {
          return unavailable("changed-source");
        }
        const bytes = buffer.subarray(0, length);
        const fingerprint = sourceFingerprint(bytes);
        if (fingerprint !== expected) return unavailable("changed-source");
        return { ok: true, text: decoder.decode(bytes), fingerprint };
      } finally {
        await handle.close();
      }
    } catch {
      signal.throwIfAborted();
      return unavailable("unavailable-source");
    }
  }

  async function exactFile(root: string, path: string, fingerprint: string): Promise<SourceFile> {
    signal.throwIfAborted();
    const key = JSON.stringify([root, path]);
    let file = files.get(key);
    if (!file) {
      file = await read(root, path, fingerprint);
      signal.throwIfAborted();
      files.set(key, file);
    }
    return file.ok && file.fingerprint !== fingerprint ? unavailable("changed-source") : file;
  }

  return {
    async verify(root: string, path: string, fingerprint: string): Promise<boolean> {
      return (await exactFile(root, path, fingerprint)).ok;
    },
    async seal(root: string, anchor: ReferenceAnchor, fingerprint: string, observation: ObservationSpan) {
      const file = await exactFile(root, anchor.path, fingerprint);
      if (!file.ok) return file;
      let code: string | null = null;
      let start = -1;
      if (anchor.kind === "symbol") {
        const language = langForPath(anchor.path);
        const symbol = language ? await defaultSymbolResolver(file.text, language, anchor.symbol) : null;
        signal.throwIfAborted();
        if (symbol && !symbol.ambiguous) {
          code = symbol.text;
          start = symbol.span?.start ?? -1;
        }
      } else if (anchor.kind === "lines") {
        code = sliceLines(file.text, anchor.lines);
        start = lineStart(file.text, anchor.lines[0]);
      }
      if (code === null) return unavailable("unavailable-source");
      const first = observation.start - start;
      const last = observation.end - start;
      if (start < 0 || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
          first < 0 || last <= first || last > code.length || last - first > RESULT_CODE_CHARS) {
        return unavailable("observation-outside-excerpt");
      }
      const observed = code.slice(first, last);
      // When the whole Reference cannot fit, use the complete observation.
      // Omitting outer context avoids cutting through an adjacent construct.
      const truncated = code.length > RESULT_CODE_CHARS;
      return {
        ok: true as const,
        range: { code: truncated ? observed : code, truncated },
        rangeStart: truncated ? observation.start : start,
        observed,
      };
    },
    clear: () => files.clear(),
  };
}
