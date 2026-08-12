#!/usr/bin/env node
/**
 * Atomic writer for the CLI's machine-local server discovery record.
 *
 * The record contains the local API token, so it is created as 0600 and kept
 * at that mode all the way through publication on POSIX. A same-directory
 * temporary file plus rename means readers see either the previous complete
 * record or the new complete record, never a partially-written JSON document.
 * Windows cannot replace an existing file with rename on every supported
 * filesystem; its replacement path briefly moves the old file aside and
 * restores it if installing the new record fails.
 */

import { randomUUID } from "node:crypto";
import {
  readFileSync,
  rmSync,
} from "node:fs";
import {
  open as openAsync,
  chmod as chmodAsync,
  lstat as lstatAsync,
  mkdir as mkdirAsync,
  rename as renameAsync,
  rm as rmAsync,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const PRIVATE_MODE = 0o600;
const WINDOWS_REPLACE_ERRORS = new Set(["EEXIST", "EPERM", "ENOTEMPTY"]);

const defaultFs = {
  mkdir: mkdirAsync,
  open: openAsync,
  chmod: chmodAsync,
  lstat: lstatAsync,
  rename: renameAsync,
  rm: rmAsync,
};

function tempPath(path, id = randomUUID()) {
  return join(dirname(path), `.${basename(path)}.${id}.tmp`);
}

function backupPath(path, id = randomUUID()) {
  return join(dirname(path), `.${basename(path)}.${id}.old`);
}

function errorCode(error) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

async function exists(fs, path) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * Publish a prepared temporary file at `destination`.
 *
 * POSIX rename replaces a regular destination atomically. On Windows, retain
 * the old file until the replacement has been installed; if the second rename
 * fails, restore it unless another writer already published a complete file.
 */
async function publish(temp, destination, fs, platform) {
  try {
    await fs.rename(temp, destination);
    return;
  } catch (error) {
    if (platform !== "win32" || !WINDOWS_REPLACE_ERRORS.has(errorCode(error))) {
      throw error;
    }
  }

  const old = await exists(fs, destination);
  if (!old) {
    // The target disappeared between the first rename and this check. Retry
    // without removing anything that a concurrent writer may have installed.
    await fs.rename(temp, destination);
    return;
  }
  if (old.isDirectory()) {
    // server.json is a file; never move a directory aside as part of fallback.
    throw new Error(`server discovery destination is a directory: ${destination}`);
  }

  const backup = backupPath(destination);
  await fs.rename(destination, backup);
  let installed = false;
  try {
    await fs.rename(temp, destination);
    installed = true;
  } finally {
    if (installed) {
      // The new record is authoritative. A failed cleanup leaves only a hidden
      // backup and does not make the successful write look like a failure.
      await fs.rm(backup, { force: true }).catch(() => {});
    } else {
      const replacement = await exists(fs, destination).catch(() => null);
      if (!replacement) {
        // Preserve the old record when publishing the replacement failed.
        await fs.rename(backup, destination).catch(() => {});
      } else {
        // Another writer won the race; do not clobber its complete record.
        await fs.rm(backup, { force: true }).catch(() => {});
      }
    }
  }
}

/**
 * Atomically write one server discovery record.
 *
 * `platform` and `fs` are injectable so Windows replacement behavior can be
 * tested on POSIX without mutating `process.platform`.
 */
export async function writeServerInfoFile(
  destination,
  record,
  options = {},
) {
  const platform = options.platform ?? process.platform;
  const fs = { ...defaultFs, ...(options.fs ?? {}) };
  await fs.mkdir(dirname(destination), { recursive: true });

  const temp = tempPath(destination, options.tempId);
  let handle;
  let descriptorPrivate = false;
  let created = false;
  let closed = false;
  try {
    // wx both avoids following a pre-existing temp symlink and makes a reused
    // random name fail safely instead of truncating another writer's file.
    handle = await fs.open(temp, "wx", PRIVATE_MODE);
    created = true;
    const bytes = JSON.stringify(record, null, 2);
    await handle.writeFile(bytes, "utf8");
    if (platform !== "win32" && typeof handle.chmod === "function") {
      // fchmod while the descriptor is still open closes the TOCTOU window
      // between creation and publication. Do it before sync so the durability
      // barrier covers both the bytes and the private mode metadata.
      await handle.chmod(PRIVATE_MODE);
      descriptorPrivate = true;
    }
    await handle.sync();
    await handle.close();
    closed = true;

    // Keep the path-level mode explicit as well. This is redundant for the
    // normal path but protects custom/open implementations and documents the
    // publication invariant for POSIX readers.
    if (platform !== "win32" && !descriptorPrivate) await fs.chmod(temp, PRIVATE_MODE);
    await publish(temp, destination, fs, platform);
  } catch (error) {
    if (handle && !closed) await handle.close().catch(() => {});
    if (created) await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Remove the discovery record only when it is still owned by this process.
 *
 * The CLI invokes this from process exit handlers, so cleanup must be
 * synchronous. A later CLI instance atomically replaces server.json with a
 * different owner token; an older instance then leaves that newer record
 * untouched when it exits.
 */
export function clearOwnedServerInfoFile(destination, ownerToken, options = {}) {
  const fs = {
    readFileSync,
    rmSync,
    ...(options.fs ?? {}),
  };

  try {
    const record = JSON.parse(fs.readFileSync(destination, "utf8"));
    if (record?.ownerToken !== ownerToken) return false;
    fs.rmSync(destination, { force: true });
    return true;
  } catch {
    // Discovery is best-effort. Missing, malformed, or inaccessible records
    // must not turn normal CLI shutdown into a failure.
    return false;
  }
}
