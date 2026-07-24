import { randomUUID } from "node:crypto";
import {
  rename as renameFile,
  unlink as unlinkFile,
  writeFile as writeTextFile,
} from "node:fs/promises";

export type AtomicReplaceOps = {
  writeFile(path: string, contents: string, encoding: "utf8"): Promise<unknown>;
  rename(from: string, to: string): Promise<unknown>;
  unlink(path: string): Promise<unknown>;
  randomId(): string;
};

const defaultOps: AtomicReplaceOps = {
  writeFile: writeTextFile,
  rename: renameFile,
  unlink: unlinkFile,
  randomId: randomUUID,
};

/**
 * Replace a text file through a unique sibling staging file. The staging file
 * is removed on every failed publish so crashes and Windows rename failures do
 * not accumulate artifacts that resemble wiki pages or routing maps.
 */
export async function atomicReplace(
  path: string,
  contents: string,
  ops: AtomicReplaceOps = defaultOps,
): Promise<void> {
  const tmp = `${path}.${ops.randomId()}.tmp`;
  try {
    await ops.writeFile(tmp, contents, "utf8");
    await ops.rename(tmp, path);
  } finally {
    await ops.unlink(tmp).catch(() => {});
  }
}
