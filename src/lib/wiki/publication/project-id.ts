/**
 * The one way a wiki gains or changes its **Project id** (CONTEXT.md): an
 * explicit request, from a caller with the authority to make it, decided and
 * written under the wiki lock.
 *
 * Nothing else writes the key. A read reports what `policy.json` holds
 * (`readWikiProjectId`), and a stamping write's policy additions
 * (`PolicyWrites`) have no field for it, so no Page write can mint one.
 */

import {
  changeProjectId,
  type ProjectIdChange,
  type ProjectIdRequest,
} from "@/lib/wiki/placement/policy";
import { withWikiWriteOrBusy } from "@/lib/wiki/store/write-lock";
import { mayMintProjectId, type CallerAuthority } from "./caller-authority";

export type EstablishProjectIdResult =
  | ProjectIdChange
  /** The caller may not mint: an Unattended run, or an authority nobody recognizes. */
  | { status: "forbidden" }
  /** Another writer holds the wiki; nothing was read or written. */
  | { status: "busy" };

/**
 * Run `request` against `wikiDir` for a caller of `authority`.
 *
 * Authority is answered first and for every request, a no-op included: an
 * Unattended `init` is refused even where an id already exists, so a script
 * learns the same thing on every checkout. To read the id, read it.
 *
 * A busy wiki is `busy`, never a degraded unlocked write: two unlocked mints
 * would each read "absent" and write a different id.
 */
export async function establishProjectId(
  wikiDir: string,
  opts: { authority: CallerAuthority; request: ProjectIdRequest },
): Promise<EstablishProjectIdResult> {
  if (!mayMintProjectId(opts.authority)) return { status: "forbidden" };
  const locked = await withWikiWriteOrBusy(wikiDir, () => changeProjectId(wikiDir, opts.request));
  return locked.ok ? locked.value : { status: "busy" };
}
