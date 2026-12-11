import { join } from "node:path";
import { userStateDir } from "../../../bin/user-state.mjs";

// The machine-local CodeWiki home (`~/.codewiki`) is declared beside the bins,
// which write into it before any bundle loads; this is its library home.
export { legacyUserSecretsPath, TEST_STATE_DIR_ENV, userStateDir } from "../../../bin/user-state.mjs";

/**
 * `~/.codewiki/.locks/<name>`: the cross-process lock directory guarding one
 * piece of user state (the registry, the secrets, the wiki write leases, …),
 * resolved now like {@link userStateDir}.
 */
export function userStateLockDir(name: string): string {
  return join(userStateDir(), ".locks", name);
}
