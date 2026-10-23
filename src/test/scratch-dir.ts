/**
 * A throwaway directory whose path compares equal to one a spawned tool prints.
 *
 * `mkdtemp` hands back the path it was given, unresolved. On macOS that is
 * `/var/folders/…`, which every child process reports as `/private/var/…`; on
 * Windows it can be an 8.3 short name (`C:\Users\RUNNER~1`), which git never
 * prints. A test that builds a path from `mkdtemp` and compares it against
 * what git, or any other spawned tool, reported is therefore comparing two
 * spellings of one directory, and fails on exactly the two platforms CI runs.
 *
 * Resolving once, at creation, is what makes the two spellings the same. Use
 * this for any scratch directory a test hands to code that shells out or
 * resolves paths; {@link hermeticScratch} in `./scratch-clones` builds on the
 * same rule when a test also needs git isolated from the developer's config.
 */

import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Make a temp directory under the system temp dir and return its resolved
 * absolute path. `prefix` names it for whoever is reading a leftover.
 */
export async function scratchDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}
