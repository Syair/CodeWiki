/**
 * The one on-disk shape shared by every machine-local artifact under the wiki
 * dir: a `version` literal followed by a validated payload, read through
 * `readFile → JSON.parse → version check → safeParse` and published through
 * `mkdir + atomicReplace`. Two kinds of file share it, and differ only in what
 * a failed read means and in who may write:
 *
 * **Reuse caches** ({@link versionedArtifact}: Survey, bootstrap, Discovery,
 * import graph, scout results). Invalidation is passive, by design. Nothing
 * here deletes or migrates a stale artifact. A version bump, a schema change,
 * or an identity key the caller no longer matches (`repositoryKey`, a content
 * hash, a prompt hash) simply fails validation, `read` reports a miss, and the
 * next successful run overwrites the file in place. That keeps every artifact
 * advisory: a corrupt, truncated, or foreign file can cost a recomputation but
 * can never fail a run or leave a half-migrated artifact behind — so callers
 * must never surface a miss as an error. Modules keep their own
 * key/fingerprint logic (only they know what identity means); this module owns
 * the plumbing around it.
 *
 * **Planning state** ({@link persistedState}: the proposal backlog, the
 * Handoff frontier, the run history). Several writers fold into one file — the
 * foreground batch and the speculative Scout-ahead lane run at once,
 * in up to three processes — so every write is a read-modify-write under the
 * file's lock, with the read *inside* it. A missing file is the empty state and
 * a corrupt one is too (corruption loses cached work, never surfaces untrusted
 * work), but a file that exists and cannot be read is an error: a
 * permission problem read as "empty" would let the next write erase the state.
 *
 * `version` is written first and stripped before payload validation, so a
 * schema describes exactly the fields a module cares about and the byte layout
 * stays `{"version":N,...}` — the shape already on users' machines.
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z, type ZodType } from "zod";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { processGlobal } from "@/lib/util/process-global";

type VersionedArtifactConfig<T> = {
  /** Absolute path of the artifact file. */
  path: string;
  /** Literal stamped into the file; anything else reads as a miss. */
  version: number;
  /** Schema over the payload — `version` is owned by this module. */
  schema: ZodType<T>;
  /**
   * Reject a raw file before it is parsed. For byte budgets that must be
   * enforced without materializing an unbounded structure (`scout-cache`).
   */
  accept?: (raw: string) => boolean;
  /**
   * Create the artifact's parent directory, in place of a bare `mkdir`. The
   * caches directly under `<wiki>/.cache/` pass `ensureWikiCacheDir`, so the
   * first write leaves that directory ignoring itself.
   */
  ensureDir?: () => Promise<unknown>;
  /** A caller with filesystem and byte bounds can read through its own gate. */
  readText?: () => Promise<string>;
};

type VersionedArtifact<T> = {
  /**
   * The stored payload, or `null` on every kind of miss: absent, unreadable,
   * malformed or truncated JSON, wrong version, wrong shape, or a `matches`
   * predicate that rejects the stored identity. Never throws for those —
   * including when `matches` itself throws (it commonly reads a sibling file
   * that may be gone).
   */
  read(matches?: (value: T) => boolean | Promise<boolean>): Promise<T | null>;
  /** Publish a payload: create the directory, then atomically replace. */
  write(value: T): Promise<void>;
  /** The exact bytes `write` would publish, for callers that gate on size. */
  serialize(value: T): string;
  /** Publish bytes produced by {@link VersionedArtifact.serialize}. */
  writeSerialized(serialized: string): Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode raw file text, or `null` for any malformed, foreign, or stale file. */
function decoder<T>(config: VersionedArtifactConfig<T>): (raw: string) => T | null {
  return (raw) => {
    if (config.accept && !config.accept(raw)) return null;
    let file: unknown;
    try {
      file = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isRecord(file) || file.version !== config.version) return null;
    const payload: Record<string, unknown> = { ...file };
    delete payload.version;
    const parsed = config.schema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  };
}

function publisher<T extends object>(config: VersionedArtifactConfig<T>) {
  const serialize = (value: T): string =>
    JSON.stringify({ version: config.version, ...value });
  const writeSerialized = async (serialized: string): Promise<void> => {
    if (config.ensureDir) await config.ensureDir();
    else await mkdir(dirname(config.path), { recursive: true });
    await atomicReplace(config.path, serialized);
  };
  return { serialize, writeSerialized };
}

export function versionedArtifact<T extends object>(
  config: VersionedArtifactConfig<T>,
): VersionedArtifact<T> {
  const decode = decoder(config);
  const { serialize, writeSerialized } = publisher(config);

  return {
    serialize,
    writeSerialized,
    async write(value) {
      await writeSerialized(serialize(value));
    },
    async read(matches) {
      try {
        const value = decode(await (config.readText?.() ?? readFile(config.path, "utf8")));
        if (value === null) return null;
        if (matches && !(await matches(value))) return null;
        return value;
      } catch {
        return null;
      }
    },
  };
}

type PersistedStateConfig<T> = VersionedArtifactConfig<T> & {
  /** The state a missing or corrupt file stands for. */
  empty: () => T;
  /** The cross-process lock every {@link PersistedState.update} holds. */
  lockDir: string;
  /**
   * The same state in a layout written before the file was versioned. Read
   * only; the next update rewrites the file in the versioned layout.
   */
  legacy?: ZodType<T>;
};

type PersistedState<T> = {
  /** A snapshot. Missing or corrupt ⇒ empty; an unreadable file throws. */
  read(): Promise<T>;
  /**
   * Read-modify-write, atomic against every other writer of this file in any
   * process: serialized in-process on a Promise chain (so contenders queue
   * rather than poll the lock) and across processes by the lock, with the read
   * taken inside both — a snapshot taken before them would overwrite whatever
   * landed while it waited. Return the next state, or `undefined` to leave the
   * file untouched; resolves to the state as it now stands. Keep `fn` to the
   * merge: slow preparation (hashing source, an Agent call) belongs before it.
   * Not re-entrant — `fn` must not update the same state.
   */
  update(fn: (current: T) => T | undefined | Promise<T | undefined>): Promise<T>;
};

const pendingUpdates = processGlobal(
  "persisted-state.updates",
  () => new Map<string, Promise<unknown>>(),
);

export function persistedState<T extends object>(
  config: PersistedStateConfig<T>,
): PersistedState<T> {
  const decode = decoder(config);
  const { serialize, writeSerialized } = publisher(config);

  const read = async (): Promise<T> => {
    let raw: string;
    try {
      raw = await readFile(config.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return config.empty();
      throw error;
    }
    const value = decode(raw);
    if (value !== null) return value;
    if (config.legacy) {
      try {
        const parsed = config.legacy.safeParse(JSON.parse(raw));
        if (parsed.success) return parsed.data;
      } catch {
        // Not JSON either way: corrupt, so empty.
      }
    }
    return config.empty();
  };

  return {
    read,
    async update(fn) {
      const key = resolve(config.path);
      const prior = pendingUpdates.get(key) ?? Promise.resolve();
      const next = prior
        .catch(() => {})
        .then(() =>
          withCrossProcessLock(config.lockDir, async () => {
            const current = await read();
            const changed = await fn(current);
            if (changed === undefined) return current;
            await writeSerialized(serialize(changed));
            return changed;
          }),
        );
      pendingUpdates.set(key, next);
      try {
        return await next;
      } finally {
        if (pendingUpdates.get(key) === next) pendingUpdates.delete(key);
      }
    },
  };
}

/**
 * A persisted list validated entry by entry: an entry that fails `entry` is
 * dropped on its own, so one damaged record costs that record, never its
 * siblings. A value that is not an array at all reads as empty.
 */
export function lenientArray<T>(entry: ZodType<T>, onDrop?: (dropped: number) => void) {
  return z
    .array(z.unknown())
    .catch([])
    .transform((items) => {
      const kept: T[] = [];
      for (const item of items) {
        const parsed = entry.safeParse(item);
        if (parsed.success) kept.push(parsed.data);
      }
      if (kept.length < items.length) onDrop?.(items.length - kept.length);
      return kept;
    });
}
