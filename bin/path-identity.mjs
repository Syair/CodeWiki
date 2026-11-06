#!/usr/bin/env node
/**
 * Whether two paths name one directory on this host: the rule behind every
 * path comparison CodeWiki makes (src/lib/util/path.ts re-exports it with the
 * rest of its path vocabulary). It lives here, dependency-free, because the
 * bins compare paths too, before any bundle loads, and a copy of the rule in
 * a bin is how one already drifted from the library's (ADR-0028's nudge
 * folded case on Windows only).
 */

import { resolve, sep } from "node:path";
import process from "node:process";

/**
 * Windows and default macOS (APFS/HFS+) volumes treat `Wiki` and `wiki` as one
 * directory; most Linux filesystems do not. Keyed off the OS rather than
 * probed: the paths compared are git's and CodeWiki's spellings of one tree,
 * or a registry path not yet created, never opened. The registry's wiki-dir
 * collisions (ADR-0023), the WikiTarget env binding, the deployment shape and
 * the Revalidation's clean check all read it, so none can fold a path another
 * compares exactly.
 *
 * The fold is conservative: on a case-sensitive volume mounted on macOS it may
 * over-match, but a false collision (a refused redirect) is far safer than a
 * missed one (two wikis silently sharing a directory).
 */
export const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

/**
 * @typedef {object} PathCaseOptions
 * @property {boolean} [foldCase] Compare case-insensitively. {@link samePath}
 *   and {@link containsPath} default to {@link CASE_INSENSITIVE_FS}: they
 *   answer "do these name one directory on this host". A containment gate
 *   whose two sides come from one resolver (`resolve` against the root, or
 *   `realpath` of both) already shares one spelling and passes `false`, so
 *   folding can never widen it on a case-sensitive volume.
 */

/**
 * Canonical form of a path for *comparison*, or as a key compared later, never
 * for storage or display. `resolve()` normalizes separators, `.`/`..` and a
 * trailing separator, but not case, so case is folded here.
 * @param {string} path
 * @param {PathCaseOptions} [options]
 * @returns {string}
 */
export function pathIdentity(path, options = {}) {
  const resolved = resolve(path);
  return (options.foldCase ?? CASE_INSENSITIVE_FS) ? resolved.toLowerCase() : resolved;
}

/**
 * Whether two paths name the same directory on this host.
 * @param {string} a
 * @param {string} b
 * @param {PathCaseOptions} [options]
 * @returns {boolean}
 */
export function samePath(a, b, options = {}) {
  return pathIdentity(a, options) === pathIdentity(b, options);
}

/**
 * Whether `root` *is* `path` or contains it. A sibling that merely shares a
 * prefix (`/repo-old` against `/repo`) is not contained, and a filesystem root
 * (`/`, `C:\`), which already ends in a separator, contains everything on it.
 * @param {string} root
 * @param {string} path
 * @param {PathCaseOptions} [options]
 * @returns {boolean}
 */
export function containsPath(root, path, options = {}) {
  const top = pathIdentity(root, options);
  const at = pathIdentity(path, options);
  return at === top || at.startsWith(top.endsWith(sep) ? top : top + sep);
}
