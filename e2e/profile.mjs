import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_STATE_DIR_ENV } from "../bin/user-state.mjs";

let profile;

function ownerExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Keep profiles if the owner is inaccessible or the PID has been reused.
    return error.code === "ESRCH";
  }
}

function removeProfile(path) {
  rmSync(path, { recursive: true, force: true, maxRetries: 4 });
}

export function isolateE2eState() {
  if (profile) return profile;
  const uid = process.getuid?.();
  const root = join(realpathSync(tmpdir()), uid === undefined ? "cw-e2e" : `cw-e2e-${uid}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = lstatSync(root);
  if (!directory.isDirectory() || (uid !== undefined && directory.uid !== uid)) {
    throw new Error(`Expected an owned e2e profile directory at ${root}`);
  }

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const owner = /^([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (entry.isDirectory() && owner && ownerExited(Number(owner[1]))) {
      removeProfile(join(root, entry.name));
    }
  }

  // Recording the PID in the name makes ownership visible as soon as mkdir
  // succeeds. A concurrent runner can never see a partially published marker.
  profile = mkdtempSync(join(root, `${process.pid}-`));
  process.once("exit", () => removeProfile(profile));
  process.env[TEST_STATE_DIR_ENV] = profile;
  return profile;
}
