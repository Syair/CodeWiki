/**
 * The one on-disk shape shared by every machine-local reuse artifact under the
 * wiki dir (Survey, bootstrap, Discovery, import graph, scout results): a
 * `version` literal followed by a validated payload, read through
 * `readFile → JSON.parse → version check → safeParse` and published through
 * `mkdir + atomicReplace`.
 *
 * **Invalidation is passive, by design.** Nothing here deletes or migrates a
 * stale artifact. A version bump, a schema change, or an identity key the
 * caller no longer matches (`repositoryKey`, a content hash, a prompt hash)
 * simply fails validation, `read` reports a miss, and the next successful run
 * overwrites the file in place. That keeps every artifact advisory: a corrupt,
 * truncated, or foreign file can cost a recomputation but can never fail a run
 * or leave a half-migrated artifact behind — so callers must never surface a
 * miss as an error. Modules keep their own key/fingerprint logic (only they
 * know what identity means); this module owns the plumbing around it.
 *
 * `version` is written first and stripped before payload validation, so a
 * schema describes exactly the fields a module cares about and the byte layout
 * stays `{"version":N,...}` — the shape already on users' machines.
 */

import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ZodType } from "zod";
import { atomicReplace } from "@/lib/fs/atomic-file";

export type VersionedArtifactConfig<T> = {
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
   * first write leaves that directory ignoring itself (ADR-0023 amendment).
   */
  ensureDir?: () => Promise<unknown>;
};

export type VersionedArtifact<T> = {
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

export function versionedArtifact<T extends object>(
  config: VersionedArtifactConfig<T>,
): VersionedArtifact<T> {
  const serialize = (value: T): string =>
    JSON.stringify({ version: config.version, ...value });

  const writeSerialized = async (serialized: string): Promise<void> => {
    if (config.ensureDir) await config.ensureDir();
    else await mkdir(dirname(config.path), { recursive: true });
    await atomicReplace(config.path, serialized);
  };

  return {
    serialize,
    writeSerialized,
    async write(value) {
      await writeSerialized(serialize(value));
    },
    async read(matches) {
      try {
        const raw = await readFile(config.path, "utf8");
        if (config.accept && !config.accept(raw)) return null;
        const file: unknown = JSON.parse(raw);
        if (!isRecord(file) || file.version !== config.version) return null;
        const payload: Record<string, unknown> = { ...file };
        delete payload.version;
        const parsed = config.schema.safeParse(payload);
        if (!parsed.success) return null;
        if (matches && !(await matches(parsed.data))) return null;
        return parsed.data;
      } catch {
        return null;
      }
    },
  };
}
