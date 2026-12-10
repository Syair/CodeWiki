import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { OperationError } from "@/lib/outcome";
import { userStateDir } from "@/lib/util/user-state";
import { cacheDir } from "@/lib/wiki/store/layout";
import { versionedArtifact } from "@/lib/wiki/store/versioned-artifact";
import { ImpactArtifactSchema, WORKSPACE_IMPACT_VERSION, type ImpactArtifact, type ImpactContext } from "./schema";
import { digest, readExact } from "./snapshot";

const MAX_ARTIFACT_BYTES = 640 * 1024;
const ARTIFACT_SLOTS = 64;

async function applicationCache(create: boolean, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const state = await realpath(userStateDir());
  signal.throwIfAborted();
  let path = state;
  for (const name of [cacheDir(""), "workspace-impact-v1"]) {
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

function entryName(context: ImpactContext): string {
  const slot = Number.parseInt(context.analysisId.slice(3, 5), 16) % ARTIFACT_SLOTS;
  return digest(context.workspaceId) + "-" + slot + ".json";
}

function artifact(dir: string, context: ImpactContext, signal: AbortSignal) {
  const name = entryName(context);
  return versionedArtifact({
    path: join(dir, name), version: WORKSPACE_IMPACT_VERSION, schema: ImpactArtifactSchema,
    accept: (raw) => Buffer.byteLength(raw) <= MAX_ARTIFACT_BYTES,
    readText: async () => {
      const read = await readExact(dir, name, MAX_ARTIFACT_BYTES, signal);
      if (read.kind !== "ok") throw new Error("Impact context unavailable.");
      return read.text;
    },
  });
}

export async function writeImpactArtifact(data: ImpactArtifact, signal: AbortSignal): Promise<boolean> {
  try {
    const dir = await applicationCache(true, signal);
    const entry = artifact(dir, data.context, signal);
    const serialized = entry.serialize(data);
    signal.throwIfAborted();
    if (Buffer.byteLength(serialized) > MAX_ARTIFACT_BYTES) return false;
    await entry.writeSerialized(serialized);
    signal.throwIfAborted();
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function readImpactArtifact(context: ImpactContext, signal: AbortSignal): Promise<ImpactArtifact> {
  try {
    const dir = await applicationCache(false, signal);
    const value = await artifact(dir, context, signal).read(({ context: stored }) =>
      stored.analysisId === context.analysisId && stored.memberId === context.memberId && stored.workspaceId === context.workspaceId);
    signal.throwIfAborted();
    if (value) return value;
  } catch {
    signal.throwIfAborted();
  }
  throw new OperationError("conflict", "The impact context is missing, mismatched or evicted. Run a new summary.");
}
