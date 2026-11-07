#!/usr/bin/env node
/**
 * Where `pnpm build:dist` (ADR-0008) puts each published bundle: the
 * launchers load them, the build scripts write and gate them, and the Ask
 * transport spawns the MCP one, so all of them read the layout here.
 *
 * Dependency-free, like every module here: the launchers import it first.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

/** The prebuilt dist directory, under the package root. */
export const DIST_DIR = "dist";

/** Each bundle's path segments under the dist directory. */
const BUNDLES = /** @type {const} */ ({
  /** The Next standalone web server. */
  server: ["server.js"],
  /** The headless CLI (src/cli). */
  cli: ["cli", "cli.mjs"],
  /** The Live endpoint (src/lib/mcp). */
  mcp: ["mcp", "server.mjs"],
});

/** The display name each bundle goes by in a launcher's error. */
const BUNDLE_NAMES = { server: "server", cli: "CLI", mcp: "MCP" };

/**
 * A bundle's file inside `distDir` (default: the package's own `dist/` under
 * `pkgRoot`; a build script may assemble into another).
 * @param {string} distDir
 * @param {keyof typeof BUNDLES} bundle
 */
export function bundleIn(distDir, bundle) {
  return join(distDir, ...BUNDLES[bundle]);
}

/**
 * A bundle's file in the package rooted at `pkgRoot`.
 * @param {string} pkgRoot
 * @param {keyof typeof BUNDLES} bundle
 */
export function distBundle(pkgRoot, bundle) {
  return bundleIn(join(pkgRoot, DIST_DIR), bundle);
}

/**
 * The built bundle a process running from the package itself spawns, found
 * from its working directory: the published web server runs with cwd at the
 * dist directory (bin/codewiki.mjs spawns it there, and Next's standalone
 * server.js chdirs to its own directory), a source checkout's dev server at
 * the package root. Null when neither holds a built bundle.
 * @param {string} dir the package root or its dist directory
 * @param {keyof typeof BUNDLES} bundle
 * @returns {string | null}
 */
export function locateBundle(dir, bundle) {
  return [bundleIn(dir, bundle), distBundle(dir, bundle)].find((path) => existsSync(path)) ?? null;
}

/**
 * What a launcher says when its bundle was never built (a source checkout,
 * or a tarball packed with --ignore-scripts).
 * @param {keyof typeof BUNDLES} bundle
 * @param {string} path
 */
export function bundleMissingMessage(bundle, path) {
  return (
    `${BUNDLE_NAMES[bundle]} bundle missing at ${path}.\n` +
    "If you are running from a source checkout, build it first:\n" +
    "  pnpm build:dist"
  );
}
