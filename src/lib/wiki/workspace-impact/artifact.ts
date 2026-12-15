import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ZodType } from "zod";
import { OperationError } from "@/lib/outcome";
import { userStateDir } from "@/lib/util/user-state";
import { cacheDir } from "@/lib/wiki/store/layout";
import { versionedArtifact } from "@/lib/wiki/store/versioned-artifact";
import { ImpactArtifactSchema, WORKSPACE_IMPACT_VERSION, type ImpactArtifact, type ImpactContext } from "./schema";
import { HintArtifactSchema, IMPACT_HINT_VERSION, type HintArtifact, type HintContext, type HintProjection } from "./hint-schema";
import { digest, readExact } from "./snapshot";

const MAX_ARTIFACT_BYTES = 640 * 1024;
const ARTIFACT_SLOTS = 64;

type CacheKind = "workspace-impact-v1" | "workspace-impact-hint-v1";

async function applicationCache(kind: CacheKind, create: boolean, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const state = await realpath(userStateDir());
  signal.throwIfAborted();
  let path = state;
  for (const name of [cacheDir(""), kind]) {
    path = join(path, name);
    if (create) await mkdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    signal.throwIfAborted();
    const entry = await lstat(path);
    signal.throwIfAborted();
    if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(path) !== path) throw new Error("Unsafe impact cache.");
    signal.throwIfAborted();
  }
  return path;
}

type Key = { workspaceId: string; id: string };

function cache<T extends object>(kind: CacheKind, version: number, schema: ZodType<T>) {
  async function entry(key: Key, create: boolean, signal: AbortSignal) {
    const dir = await applicationCache(kind, create, signal);
    const slot = Number.parseInt(key.id.slice(3, 5), 16) % ARTIFACT_SLOTS;
    const name = digest(key.workspaceId) + "-" + slot + ".json";
    return versionedArtifact({
      path: join(dir, name), version, schema,
      accept: (raw) => Buffer.byteLength(raw) <= MAX_ARTIFACT_BYTES,
      readText: async () => {
        const read = await readExact(dir, name, MAX_ARTIFACT_BYTES, signal);
        if (read.kind !== "ok") throw new Error("Impact context unavailable.");
        return read.text;
      },
    });
  }
  return {
    async write(key: Key, data: T, signal: AbortSignal): Promise<boolean> {
      try {
        const record = await entry(key, true, signal);
        const serialized = record.serialize(data);
        signal.throwIfAborted();
        if (Buffer.byteLength(serialized) > MAX_ARTIFACT_BYTES) return false;
        await record.writeSerialized(serialized);
        signal.throwIfAborted();
        return true;
      } catch {
        signal.throwIfAborted();
        return false;
      }
    },
    async read(key: Key, signal: AbortSignal, matches: (value: T) => boolean, retry: string): Promise<T> {
      try {
        const record = await entry(key, false, signal);
        const value = await record.read(matches);
        signal.throwIfAborted();
        if (value) return value;
      } catch {
        signal.throwIfAborted();
      }
      throw new OperationError("conflict", `The impact context is missing, mismatched or evicted. Run a new ${retry}.`);
    },
  };
}

const summaries = cache("workspace-impact-v1", WORKSPACE_IMPACT_VERSION, ImpactArtifactSchema);
const hints = cache("workspace-impact-hint-v1", IMPACT_HINT_VERSION, HintArtifactSchema);

export function writeImpactArtifact(data: ImpactArtifact, signal: AbortSignal) {
  return summaries.write({ workspaceId: data.context.workspaceId, id: data.context.analysisId }, data, signal);
}

export function readImpactArtifact(context: ImpactContext, signal: AbortSignal) {
  return summaries.read({ workspaceId: context.workspaceId, id: context.analysisId }, signal, ({ context: stored }) =>
    stored.analysisId === context.analysisId && stored.memberId === context.memberId && stored.workspaceId === context.workspaceId,
  "summary");
}

export function hintContext(context: ImpactContext, projection: HintProjection): HintContext {
  return {
    version: IMPACT_HINT_VERSION, workspaceId: context.workspaceId,
    id: "ih_" + digest([IMPACT_HINT_VERSION, context.analysisId, projection]),
  };
}

export function writeHintArtifact(data: HintArtifact, signal: AbortSignal) {
  return hints.write(hintContext(data.context, data.projection), data, signal);
}

export function readHintArtifact(key: HintContext, signal: AbortSignal) {
  return hints.read(key, signal, ({ context, projection }) =>
    context.workspaceId === key.workspaceId && hintContext(context, projection).id === key.id, "hint");
}
