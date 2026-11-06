#!/usr/bin/env node
/**
 * The oldest Node CodeWiki runs on, read from package.json `engines`, the
 * one place it is declared. npm only *warns* on an engines mismatch, so each
 * bin checks it before loading a bundle: below the floor, the web server
 * crashes on boot and an MCP client sees nothing but a dead pipe, neither of
 * which names the cause. The node bundles target the same floor
 * (scripts/node-bundle.mjs).
 *
 * Dependency-free, like every module here: it runs before anything else does.
 */

import { readFileSync } from "node:fs";
import process from "node:process";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const declared = manifest.engines?.node;
const match = /^>=(\d+)\.(\d+)(?:\.\d+)?$/.exec(declared ?? "");
if (!match) {
  // A range this cannot read would silently turn the check off.
  throw new Error(`package.json engines.node must be ">=MAJOR.MINOR[.PATCH]", found ${JSON.stringify(declared)}`);
}

/** The floor, as `engines.node` declares it. */
export const NODE_FLOOR = { major: Number(match[1]), minor: Number(match[2]) };

/**
 * Why `version` is below the floor, worded for the operator, or null when it
 * is not.
 * @param {string} [version]
 * @returns {string | null}
 */
export function nodeFloorFailure(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  if (major > NODE_FLOOR.major || (major === NODE_FLOOR.major && minor >= NODE_FLOOR.minor)) {
    return null;
  }
  return `requires Node ${NODE_FLOOR.major}.${NODE_FLOOR.minor} or newer, found ${version}`;
}
