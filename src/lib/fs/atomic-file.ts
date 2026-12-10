import { randomUUID } from "node:crypto";
import {
  open,
  rename as renameFile,
  unlink as unlinkFile,
  writeFile as writeTextFile,
} from "node:fs/promises";

/**
 * How the staging file is created: exclusively (`wx`, so a staging name can
 * never be an existing file, link included), and with `mode` from the start
 * when given, so restricted bytes are never staged readable even briefly.
 */
type StagingWrite = { encoding: "utf8"; flag: "wx"; mode?: number };

type AtomicReplaceOps = {
  writeFile(path: string, contents: string | Uint8Array, options: StagingWrite): Promise<unknown>;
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

// Windows can transiently reject replacing an existing file while another
// writer is finishing its rename (or a watcher briefly has the target open).
// Keep the retry bounded: a persistent permission/lock failure must still
// reach the caller rather than turning a single write into an unbounded wait.
const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200] as const;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function isRetryableRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && RETRYABLE_RENAME_CODES.has(code);
}

async function renameWithRetry(
  from: string,
  to: string,
  rename: AtomicReplaceOps["rename"],
  beforeRename?: () => Promise<void>,
): Promise<void> {
  for (let retry = 0; ; retry += 1) {
    // A failed rename can leave time for the reviewed dependencies to change.
    if (beforeRename) await beforeRename();
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const delay = isRetryableRenameError(err)
        ? RENAME_RETRY_DELAYS_MS[retry]
        : undefined;
      if (delay === undefined) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Replace a file through a unique sibling staging file. The staging file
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
 *
 * `mode` is the published file's permission bits: the rename moves the staged
 * inode into place, so the file keeps the mode it was staged with whatever the
 * old file had (Windows ignores it).
 */
export async function atomicReplace(
  path: string,
  contents: string | Uint8Array,
  options: { mode?: number; ops?: AtomicReplaceOps; beforeRename?: () => Promise<void> } = {},
): Promise<void> {
  const ops = options.ops ?? defaultOps;
  const tmp = `${path}.${ops.randomId()}.tmp`;
  try {
    await ops.writeFile(tmp, contents, {
      encoding: "utf8",
      flag: "wx",
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    });
    await ops.sync(tmp);
    await renameWithRetry(tmp, path, ops.rename, options.beforeRename);
  } finally {
    await ops.unlink(tmp).catch(() => {});
  }
}
