import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The machine-local, per-user CodeWiki directory (`~/.codewiki`): the project
 * registry (ADR-0009) and the per-project state beside it. Never part of any
 * project's wiki. Read at call time, so a test that points `HOME` elsewhere
 * reaches a throwaway directory.
 */
export function userStateDir(): string {
  return join(homedir(), ".codewiki");
}
