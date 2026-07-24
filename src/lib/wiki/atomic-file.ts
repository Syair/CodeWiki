import { randomUUID } from "node:crypto";
import {
  open,
  rename as renameFile,
  unlink as unlinkFile,
  writeFile as writeTextFile,
} from "node:fs/promises";

export type AtomicReplaceOps = {
  writeFile(path: string, contents: string, encoding: "utf8"): Promise<unknown>;
  /** Flush a staged file's bytes to stable storage. See {@link atomicReplace}. */
  sync(path: string): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  unlink(path: string): Promise<unknown>;
  randomId(): string;
};

/** fsync a path by reopening it — the staging file is already fully written. */
async function syncFile(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const defaultOps: AtomicReplaceOps = {
  writeFile: writeTextFile,
  sync: syncFile,
  rename: renameFile,
  unlink: unlinkFile,
  randomId: randomUUID,
};

/**
 * Replace a text file through a unique sibling staging file. The staging file
 * is removed on every failed publish so crashes and Windows rename failures do
 * not accumulate artifacts that resemble wiki pages or routing maps.
 *
 * The staged bytes are fsynced *before* the rename. `rename` is atomic with
 * respect to other processes but is not a durability barrier: without the sync
 * the directory entry can reach stable storage ahead of the data blocks, so a
 * power loss publishes a torn or zero-length page over content that was fine.
 * We deliberately do not fsync the containing directory afterwards — that only
 * governs whether the rename itself survives, and losing the rename leaves the
 * previous good file in place, which is the safe outcome.
 */
export async function atomicReplace(
  path: string,
  contents: string,
  ops: AtomicReplaceOps = defaultOps,
): Promise<void> {
  const tmp = `${path}.${ops.randomId()}.tmp`;
  try {
    await ops.writeFile(tmp, contents, "utf8");
    await ops.sync(tmp);
    await ops.rename(tmp, path);
  } finally {
    await ops.unlink(tmp).catch(() => {});
  }
}
