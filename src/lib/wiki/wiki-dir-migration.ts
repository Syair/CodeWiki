/**
 * Migrate a project's wiki directory (ADR-0023): move it wholesale to a new
 * location and repoint the registry at it, as one transaction. The registry
 * owns the record and the transaction (`repointOutput`); this module owns
 * what only the wiki layer knows: whether a directory holds a wiki CodeWiki
 * may move, how to move it across filesystems, and the wiki write lease that
 * keeps a generation from writing into either side meanwhile.
 */

import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { repointOutput, type Project, type Registry } from "@/lib/projects/registry";
import { samePath } from "@/lib/util/path";
import { ROUTING_MAP_FILE } from "./layout";
import { WIKI_POLICY_FILE } from "./policy";
import { withWikiWritesOrBusy } from "./write-lock";

async function pathIsDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `dir` exists and contains at least one entry. */
async function dirHasContent(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

/** Page-file extension of `layout.ts`'s `<slug>.mdx` convention. */
const PAGE_EXT = ".mdx";

/**
 * Every top-level name CodeWiki mints inside a wiki dir: the routing map, the
 * wiki policy (ADR-0040), the `.mdx` pages, the dot-prefixed artifacts and runtime state (`.survey.md`,
 * `.clusters.json`, `.locks/`, `.cache/` — all declared in `layout.ts`), and
 * `atomicReplace` staging siblings a kill may have orphaned.
 */
function isWikiArtifact(name: string): boolean {
  return (
    name === ROUTING_MAP_FILE ||
    name === WIKI_POLICY_FILE ||
    name.startsWith(".") ||
    name.endsWith(PAGE_EXT) ||
    name.endsWith(".tmp")
  );
}

/**
 * Whether `dir` holds a wiki CodeWiki wrote, and may therefore move. Nothing
 * validates that a project's `outputPath` names a directory CodeWiki created —
 * `setOutputPath` is a records-only repoint — yet `migrateOutput` relocates
 * whatever it names. So ownership is established from the contents: a routing
 * map is present, or every entry is a wiki artifact and at least one is a page.
 */
async function looksLikeWiki(dir: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return false;
  }
  if (entries.includes(ROUTING_MAP_FILE)) return true;
  return entries.some((name) => name.endsWith(PAGE_EXT)) && entries.every(isWikiArtifact);
}

export type MigrationFs = {
  mkdir: typeof mkdir;
  rename: typeof rename;
  cp: typeof cp;
  rm: typeof rm;
};

const defaultMigrationFs: MigrationFs = { mkdir, rename, cp, rm };

type DirectoryMove = {
  /** Undo the move; source remains authoritative after a failed transaction. */
  rollback: () => Promise<void>;
  /** Complete deferred source cleanup after registry persistence succeeds. */
  finalize: () => Promise<void>;
};

async function restoreEmptyDestination(
  dest: string,
  existed: boolean,
  fs: MigrationFs,
): Promise<void> {
  if (!existed) return;
  await fs.mkdir(dest, { recursive: true });
}

/** Move a directory, falling back to staged copy+remove across filesystems. */
async function moveDir(
  src: string,
  dest: string,
  fs: MigrationFs = defaultMigrationFs,
): Promise<DirectoryMove> {
  await fs.mkdir(dirname(dest), { recursive: true });
  const destinationExisted = await pathExists(dest);
  if (destinationExisted) {
    // migrateOutput has already rejected non-empty destinations. Removing an
    // empty one lets rename install the source atomically while preserving the
    // ability to recreate that empty directory if the transaction rolls back.
    // Re-check here as well: an unrelated writer could populate the directory
    // between validation and this move, and migration must never clobber it.
    if (!(await pathIsDirectory(dest))) {
      throw new Error(`Destination already exists: ${dest}.`);
    }
    if (await dirHasContent(dest)) {
      throw new Error(`Destination is not empty: ${dest}.`);
    }
    await fs.rm(dest, { recursive: true, force: true });
  }
  try {
    await fs.rename(src, dest);
    return {
      rollback: async () => {
        if (await pathExists(src)) return;
        await fs.rename(dest, src);
        await restoreEmptyDestination(dest, destinationExisted, fs);
      },
      finalize: async () => {},
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      // Copy to a private sibling first. Until the final same-filesystem
      // rename, readers see neither a partial destination nor a split tree.
      const staging = join(
        dirname(dest),
        `.${basename(dest)}.migration-${randomUUID()}`,
      );
      try {
        await fs.cp(src, staging, { recursive: true });
        await fs.rename(staging, dest);
      } catch (copyError) {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
        await restoreEmptyDestination(dest, destinationExisted, fs).catch(() => {});
        throw copyError;
      }
      const tombstone = join(
        dirname(src),
        `.${basename(src)}.migration-${randomUUID()}`,
      );
      try {
        await fs.rename(src, tombstone);
      } catch (tombstoneError) {
        await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        await restoreEmptyDestination(dest, destinationExisted, fs).catch(() => {});
        throw tombstoneError;
      }
      return {
        rollback: async () => {
          await fs.rm(dest, { recursive: true, force: true });
          await fs.rename(tombstone, src);
          await restoreEmptyDestination(dest, destinationExisted, fs);
        },
        finalize: async () => {
          // The destination is committed and the tombstone is no longer part
          // of the registry's effective wiki path. Cleanup is best effort: a
          // hidden tombstone is safer than deleting the only complete source
          // copy after a successful registry commit.
          await fs.rm(tombstone, { recursive: true, force: true }).catch(() => {});
        },
      };
    }
    await restoreEmptyDestination(dest, destinationExisted, fs).catch(() => {});
    throw err;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Move the project's current wiki directory to `outputPath` (blank: back to
 * the in-repo default), then repoint `outputPath`. Self-contained — the source
 * is the project's *current* effective wiki dir, so it never depends on a
 * prior `setOutputPath`.
 *
 * Guards: the destination must not be the same as the source, must be empty if
 * it exists, must not collide with another project, and the source must have
 * content, look like a wiki CodeWiki owns, and not be mid-generation.
 */
export async function migrateOutput(
  path: string,
  outputPath: string | null,
  options: {
    fs?: Partial<MigrationFs>;
    lockWaitMs?: number;
    /** Test seam for proving registry-write rollback without global mocks. */
    writeRegistry?: (registry: Registry) => Promise<void>;
  } = {},
): Promise<Project> {
  const fs: MigrationFs = { ...defaultMigrationFs, ...options.fs };
  return repointOutput(path, outputPath, {
    writeRegistry: options.writeRegistry,
    holdDirs: async (dirs, work) => {
      const locked = await withWikiWritesOrBusy(dirs, work, { waitMs: options.lockWaitMs });
      if (!locked.ok) {
        throw new Error("A wiki generation is in progress; try again when it finishes.");
      }
      return locked.value;
    },
    relocate: async ({ from: src, to: dest }) => {
      if (samePath(src, dest)) return;
      if (!(await dirHasContent(src))) {
        throw new Error(`Nothing to migrate: ${src} is empty.`);
      }
      if (!(await looksLikeWiki(src))) {
        throw new Error(
          `Refusing to migrate ${src}: it does not hold a CodeWiki wiki ` +
            `(no ${ROUTING_MAP_FILE} and no ${PAGE_EXT} pages, or files CodeWiki ` +
            `did not write). Migrate moves the whole directory, so point the ` +
            `output path at the wiki itself, or repoint it without moving.`,
        );
      }
      // Preserve the historical allowance for an empty directory while
      // refusing files or directories that could contain user data.
      if ((await pathExists(dest)) && !(await pathIsDirectory(dest))) {
        throw new Error(`Destination already exists: ${dest}.`);
      }
      if (await dirHasContent(dest)) {
        throw new Error(`Destination is not empty: ${dest}.`);
      }
      return moveDir(src, dest, fs);
    },
  });
}
