import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { OperationError } from "@/lib/outcome";
import type { WorkspaceDefinition } from "@/lib/projects/workspace-location";
import { pathIdentity } from "@/lib/util/path";
import { workspaceDefinitionFingerprint } from "@/lib/wiki/workspace/workspace-basis";

/** A copied workspace.json must not let a caller start a scan at another location.
 * Both processes derive this from the folder they actually see. No member paths
 * or registry lookups cross the wire. */
export async function discoveryScope(location: string, definition: WorkspaceDefinition): Promise<string> {
  try {
    const path = await realpath(location);
    const dir = await stat(path, { bigint: true });
    if (dir.isDirectory()) {
      return createHash("sha256").update(JSON.stringify([
        pathIdentity(path), String(dir.dev), String(dir.ino), workspaceDefinitionFingerprint(definition),
      ])).digest("hex");
    }
  } catch {
    // Do not expose the registered location to an unrecognized caller.
  }
  throw new OperationError("conflict", "The Workspace save location could not be verified.");
}

export async function checkDiscoveryScope(expected: string, location: string, definition: WorkspaceDefinition) {
  if (expected !== await discoveryScope(location, definition)) {
    throw new OperationError("conflict", "The registered Workspace and its selected save location disagree.");
  }
}
