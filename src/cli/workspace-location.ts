import { resolve } from "node:path";
import { resolveAgentWorkspaceDir, WORKSPACE_DIR_VARIABLE } from "@/lib/wiki/workspace/workspace-map-agent";
import { stringFlag, type ParsedArgs } from "./args";
import type { CliIo } from "./io";

/** CLI flags are shell-relative; the agent environment variable is already absolute. */
export function cliWorkspaceConfiguration(args: ParsedArgs, io: CliIo): { dir: string; name: string } {
  const flag = stringFlag(args, "workspace");
  const variable = io.env[WORKSPACE_DIR_VARIABLE];
  return flag !== undefined
    ? { dir: resolve(io.cwd, flag), name: "--workspace" }
    : { dir: variable ?? "", name: variable?.trim() ? WORKSPACE_DIR_VARIABLE : `--workspace or ${WORKSPACE_DIR_VARIABLE}` };
}

export function cliWorkspaceLocation(args: ParsedArgs, io: CliIo): () => Promise<string> {
  return () => resolveAgentWorkspaceDir(cliWorkspaceConfiguration(args, io));
}
