import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_STATE_DIR_ENV, TEST_STATE_TRACK_USERS_ENV } from "../bin/user-state.mjs";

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

function hasLiveUsers(directory) {
  try {
    return readdirSync(directory).some((name) => /^[1-9][0-9]*$/.test(name) && !ownerExited(Number(name)));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

function reapProfile(path) {
  const users = join(path, ".users");
  if (hasLiveUsers(users)) return;

  // Close admission before checking again. A child may have registered after
  // the first scan, and a child that starts after the rename must fail closed.
  const sealed = join(path, ".exiting-users");
  try {
    renameSync(users, sealed);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!hasLiveUsers(sealed)) rmSync(path, { recursive: true, force: true, maxRetries: 4 });
}

export function isolateE2eState() {
  if (profile) return profile;
  const uid = process.getuid?.();
  // Earlier runners recorded only their own PID. Those directories do not
  // carry enough information to tell whether an orphan still uses them.
  const root = join(realpathSync(tmpdir()), uid === undefined ? "cw-pw" : `cw-pw-${uid}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = lstatSync(root);
  if (!directory.isDirectory() || (uid !== undefined && directory.uid !== uid)) {
    throw new Error(`Expected an owned e2e profile directory at ${root}`);
  }

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const owner = /^([1-9][0-9]{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (entry.isDirectory() && owner && ownerExited(Number(owner[1]))) {
      reapProfile(join(root, entry.name));
    }
  }

  // The name records ownership before the directory can be seen by a reaper.
  profile = mkdtempSync(join(root, `${process.pid}-`));
  process.once("exit", () => reapProfile(profile));
  mkdirSync(join(profile, ".users"));
  process.env[TEST_STATE_DIR_ENV] = profile;
  process.env[TEST_STATE_TRACK_USERS_ENV] = "1";
  // The opt-in for the e2e profile's model endpoint (src/lib/agents/test-endpoint.ts).
  process.env.CODEWIKI_E2E = "1";
  return profile;
}
