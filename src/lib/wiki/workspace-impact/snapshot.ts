import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Dirent } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { sourceFingerprint } from "@/lib/code/hash";
import { OperationError } from "@/lib/outcome";
import { readSaveDirectory, sameSaveDirectory, type SaveDirectory } from "@/lib/projects/workspace-location";
import { resolveContainedPath } from "@/lib/repository-path";
import { isImpactPath, type ImpactLimits } from "./schema";

export const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
export const digest = (value: unknown): string => sourceFingerprint(JSON.stringify(value));
export const MAX_FILE_BYTES = 400_000;
export const MAX_MAP_BYTES = 1_048_576;

export type ImpactDirectory = SaveDirectory & { registeredPath?: string };

export async function readImpactDirectory(path: string, signal: AbortSignal): Promise<SaveDirectory | null> {
  signal.throwIfAborted();
  const directory = await readSaveDirectory(path).catch(() => null);
  signal.throwIfAborted();
  return directory;
}

async function directDirectoryStat(path: string, signal: AbortSignal): Promise<BigIntStats | "linked" | null> {
  const { root } = parse(path);
  let prefix = root;
  let stat: BigIntStats | null = null;
  // Inspect each component before descending through it. On Windows lstat
  // follows native case and short-name aliases but identifies junctions as links.
  for (const part of ["", ...path.slice(root.length).split(sep).filter(Boolean)]) {
    signal.throwIfAborted();
    prefix = join(prefix, part);
    stat = await lstat(prefix, { bigint: true }).catch(() => null);
    signal.throwIfAborted();
    if (stat?.isSymbolicLink()) return "linked";
    if (!stat?.isDirectory()) return null;
  }
  return stat;
}

/** An unpinned registration can establish an analysis pin only through a direct path. */
export async function readDirectImpactDirectory(path: string, signal: AbortSignal): Promise<SaveDirectory | "linked" | null> {
  if (!isAbsolute(path)) return null;
  const absolute = resolve(path);
  const before = await directDirectoryStat(absolute, signal);
  if (!before || before === "linked") return before;
  const directory = await readImpactDirectory(absolute, signal);
  const after = await directDirectoryStat(absolute, signal);
  if (!after || after === "linked") return after;
  return directory && directory.device === before.dev && directory.inode === before.ino &&
    directory.device === after.dev && directory.inode === after.ino ? directory : null;
}

export async function assertImpactDirectory(directory: ImpactDirectory, signal: AbortSignal): Promise<void> {
  // Re-resolve the registration for a checkout. Its canonical root can survive
  // a retargeted junction even though the registration no longer reaches it.
  const current = await readImpactDirectory(directory.registeredPath ?? directory.path, signal);
  if (!current || !sameSaveDirectory(directory, current)) {
    throw new OperationError("conflict", "A pinned Workspace directory changed during analysis.");
  }
}

type ReadResult =
  | { kind: "ok"; text: string; hash: string; bytes: number; gitBlob: [string, string]; stamp: string }
  | { kind: "missing" | "unsafe" | "unreadable" | "limit" };

type Listing =
  | { kind: "ok"; entries: Dirent[] }
  | Exclude<ReadResult, { kind: "ok" }>;

function readFailure(error: unknown): ReadResult & { kind: "missing" | "unreadable" } {
  return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
}

// Only the exact canonical pathname is admitted, with no traversal through links when a leaf is missing.
export async function safePath(root: string, path: string, signal: AbortSignal) {
  if (!isImpactPath(path)) return { kind: "unsafe" } as const;
  let parent = root;
  try {
    if (await realpath(root) !== root) return { kind: "unsafe" } as const;
    for (const name of path.split("/")) {
      signal.throwIfAborted();
      parent = join(parent, name);
      const entry = await lstat(parent);
      if (entry.isSymbolicLink()) return { kind: "unsafe" } as const;
    }
    const contained = await resolveContainedPath(root, path, { lexical: "relative", realRoot: root });
    signal.throwIfAborted();
    if (!contained.ok || contained.canonicalPath !== path) return { kind: "unsafe" } as const;
    return { kind: "ok", path: contained.real } as const;
  } catch (error) {
    signal.throwIfAborted();
    return readFailure(error);
  }
}

export async function readExact(
  root: string, path: string, limit: number, signal: AbortSignal, directory?: ImpactDirectory,
): Promise<ReadResult> {
  if (directory) await assertImpactDirectory(directory, signal);
  const safe = await safePath(root, path, signal);
  if (safe.kind !== "ok") return safe;
  try {
    const before = await lstat(safe.path, { bigint: true });
    if (!before.isFile()) return { kind: "unsafe" };
    if (before.size > limit) return { kind: "limit" };
    signal.throwIfAborted();
    const handle = await open(safe.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      const sameFile = (stat: typeof opened) => stat.ino === opened.ino && stat.dev === opened.dev;
      const stillSafe = await safePath(root, path, signal);
      if (stillSafe.kind !== "ok" || !opened.isFile() || !sameFile(before) ||
          !sameFile(await lstat(stillSafe.path, { bigint: true }))) {
        return { kind: "unsafe" };
      }
      if (directory) await assertImpactDirectory(directory, signal);
      if (opened.size > limit) return { kind: "limit" };
      const expectedSize = Number(opened.size);
      const bytes = Buffer.allocUnsafe(expectedSize + 1);
      let size = 0;
      while (size < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (directory) await assertImpactDirectory(directory, signal);
      signal.throwIfAborted();
      const stamp = exactFileStamp(after);
      if (size !== expectedSize || stamp !== exactFileStamp(opened)) {
        return { kind: "unreadable" };
      }
      if (directory) {
        // The handle must still name the entry in the pinned directory.
        // A directory can be restored while an open handle keeps its replacement alive.
        const named = await lstat(safe.path, { bigint: true });
        await assertImpactDirectory(directory, signal);
        if (!named.isFile() || exactFileStamp(named) !== stamp) return { kind: "unsafe" };
      }
      const source = bytes.subarray(0, size);
      const header = "blob " + size + "\0";
      const gitHash = (algorithm: string) => createHash(algorithm).update(header).update(source).digest("hex");
      return {
        kind: "ok", text: source.toString("utf8"), hash: sourceFingerprint(source), bytes: size,
        gitBlob: [gitHash("sha1"), gitHash("sha256")], stamp,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof OperationError) throw error;
    return readFailure(error);
  }
}

export function exactFileStamp(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export type ScanBudget = { files: number; entries: number; bytes: number };
export function scanBudget(limits: ImpactLimits): ScanBudget {
  return { files: limits.scanFiles, entries: limits.scanEntries, bytes: limits.scanBytes };
}

/** Every consumer of a file uses the bytes that supply its snapshot fingerprint. */
export class ImpactSnapshot {
  private readonly files = new Map<string, ReadResult>();
  private readonly directories = new Map<string, Listing>();

  constructor(
    readonly root: string, private readonly budget: ScanBudget, readonly signal: AbortSignal,
    private readonly directory?: ImpactDirectory,
  ) {}

  async verify(): Promise<void> {
    if (this.directory) await assertImpactDirectory(this.directory, this.signal);
  }

  async read(path: string, limit = MAX_FILE_BYTES): Promise<ReadResult> {
    this.signal.throwIfAborted();
    const cached = this.files.get(path);
    if (cached) return cached;
    if (this.budget.files === 0 || this.budget.bytes === 0) return { kind: "limit" };
    this.budget.files--;
    await this.verify();
    const result = await readExact(this.root, path, Math.min(this.budget.bytes, limit), this.signal);
    await this.verify();
    this.signal.throwIfAborted();
    if (result.kind === "ok") this.budget.bytes -= result.bytes;
    this.files.set(path, result);
    return result;
  }

  async list(path = ""): Promise<Listing> {
    this.signal.throwIfAborted();
    const cached = this.directories.get(path);
    if (cached) return cached;
    await this.verify();
    const result = await this.listOnce(path);
    await this.verify();
    this.signal.throwIfAborted();
    this.directories.set(path, result);
    return result;
  }

  private async listOnce(path: string): Promise<Listing> {
    if (this.budget.entries === 0) return { kind: "limit" };
    const safe = path ? await safePath(this.root, path, this.signal) : { kind: "ok" as const, path: this.root };
    if (safe.kind !== "ok") return safe;
    try {
      if (await realpath(safe.path) !== safe.path) return { kind: "unsafe" };
      const entries: Dirent[] = [];
      const dir = await opendir(safe.path);
      for await (const entry of dir) {
        this.signal.throwIfAborted();
        if (this.budget.entries === 0) return { kind: "limit" };
        this.budget.entries--;
        entries.push(entry);
      }
      return { kind: "ok", entries: entries.sort((a, b) => compareText(a.name, b.name)) };
    } catch (error) {
      this.signal.throwIfAborted();
      return readFailure(error);
    }
  }

  fingerprint(): string {
    const files = [...this.files].sort(([a], [b]) => compareText(a, b)).map(([path, result]) =>
      [path, result.kind, result.kind === "ok" ? result.hash : null]);
    const directories = [...this.directories].sort(([a], [b]) => compareText(a, b)).map(([path, result]) =>
      [path, result.kind, result.kind === "ok" ? result.entries.map((e) => [e.name, e.isFile(), e.isDirectory(), e.isSymbolicLink()]) : null]);
    const physical = this.directory ? [String(this.directory.device), String(this.directory.inode)] : null;
    return digest([this.root, physical, files, directories]);
  }

  fileFingerprint(): string {
    return digest([...this.files].sort(([a], [b]) => compareText(a, b)).map(([path, result]) =>
      [path, result.kind, result.kind === "ok" ? result.hash : null]));
  }

  dirtyFingerprint(tree: ReadonlyMap<string, string>, shaLength: number, staged: string): string | null {
    const differences: unknown[] = [];
    for (const [path, file] of [...this.files].sort(([a], [b]) => compareText(a, b))) {
      const blob = tree.get(path);
      if (file.kind === "ok" && file.gitBlob[shaLength === 40 ? 0 : 1] !== blob) differences.push([path, file.hash]);
      if (file.kind === "missing" && blob) differences.push([path, null]);
    }
    return staged || differences.length ? digest([staged, differences]) : null;
  }
}

export async function canonicalDirectory(path: string, signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  try {
    const real = await realpath(resolve(path));
    const entry = await lstat(real);
    signal.throwIfAborted();
    return entry.isDirectory() ? real : null;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}
