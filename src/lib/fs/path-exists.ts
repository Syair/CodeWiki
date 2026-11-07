import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";

/** Whether F_OK succeeds; every access error counts as absent. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether stat identifies a directory; every inspection error counts as false. */
export async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
