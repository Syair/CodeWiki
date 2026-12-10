import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { OperationError } from "@/lib/outcome";
import { effectiveWikiDir, readRegistry, type Project } from "@/lib/projects/registry";
import { readDefinition, readSaveDirectory, sameSaveDirectory, type SaveDirectory } from "@/lib/projects/workspace-location";
import { MAX_WORKSPACE_MEMBERS, readWorkspace } from "@/lib/projects/workspaces";
import { containsPath, pathIdentity } from "@/lib/util/path";
import { readProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { publicText } from "@/lib/wiki/relationship-discovery/proposal";
import { WIKI_DIR, WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { readDirectImpactDirectory, readExact } from "@/lib/wiki/workspace-impact/snapshot";
import { accessMember, memberName } from "@/lib/wiki/workspace/members";
import { projectIdOpenings, type ProjectCheckout } from "@/lib/wiki/workspace/project-checkouts";
import type { WorkspaceAskGap, WorkspaceAskMember, WorkspaceAskScope } from "./workspace-contract";

const MAX_STATE_BYTES = 1024 * 1024;
const MAX_DEFINITION_BYTES = 128 * 1024;
const MAX_POLICY_BYTES = 32 * 1024;
const MAX_REGISTERED_CHECKOUTS = 64;

export type AskWiki = {
  projectId: ProjectId;
  target: WikiTarget;
  source: SaveDirectory;
  wiki: SaveDirectory;
};

export type ScopedMember = {
  identity: string;
  info: WorkspaceAskMember;
  wiki?: AskWiki;
};

/**
 * The opaque id a member is reported under: per Workspace and checkout, so it
 * names a member with no Project id, or one sharing its id, and leaks no path.
 * The app computes it too, so a conversation can say which member list it froze.
 */
export function askMemberId(workspaceId: string, identity: string): string {
  return createHash("sha256").update(JSON.stringify([workspaceId, identity])).digest("hex");
}

/**
 * What a turn must find unchanged before its scope is used: each member of
 * the Workspace, the Project id it is searched under (null when it is not
 * searched), and the physical source and wiki directories behind it. A changed
 * member list, a rebinding of a shared Project id or a moved checkout each
 * change it. Opaque: no path or file identity leaves the server.
 */
export function askAuthority(members: readonly ScopedMember[]): string {
  const rows = members
    .map(({ info, wiki }) => [
      info.memberId,
      wiki ? wiki.projectId : null,
      wiki ? [wiki.source.path, String(wiki.source.device), String(wiki.source.inode)] : null,
      wiki ? [wiki.wiki.path, String(wiki.wiki.device), String(wiki.wiki.inode)] : null,
    ])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** A selected Project id is no member's now: the conversation's scope changed under it. */
export class AskScopeChangedError extends Error {}

export function askPublicText(text: string, max = Infinity): string {
  return publicText(text.replace(/\bfile:\/{2,}[^\r\n<>"'`\])]+/giu, "[path]"), max);
}

async function readMetadata(path: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  // The configured state dir and Workspace save location may themselves be aliases.
  const registeredPath = dirname(path);
  const dir = await readSaveDirectory(registeredPath);
  const file = await readExact(dir.path, basename(path), limit, signal, { ...dir, registeredPath });
  if (file.kind === "ok" || file.kind === "missing") return file;
  throw new Error("Workspace Ask could not read metadata.");
}

function metadataText(file: Awaited<ReturnType<typeof readMetadata>>): string {
  if (file.kind === "ok") return file.text;
  throw Object.assign(new Error("Workspace Ask metadata is missing."), { code: "ENOENT" });
}

async function authorityStillMatches(observed: ReadonlyMap<string, string | null>, signal: AbortSignal) {
  // A later binding read can overlap a registry edit. Reread the full set
  // twice against the snapshot used for openings. Edits after a file's last
  // reread can still race the response.
  try {
    for (let pass = 0; pass < 2; pass++) {
      for (const [path, hash] of observed) {
        const file = await readMetadata(path, MAX_STATE_BYTES, signal);
        if ((file.kind === "ok" ? file.hash : null) !== hash) return false;
      }
    }
    return true;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

async function readCheckout(
  project: Project,
  signal: AbortSignal,
): Promise<ProjectCheckout & { directory: SaveDirectory | null; source: SaveDirectory | null; uncertain: boolean }> {
  signal.throwIfAborted();
  const wikiDir = effectiveWikiDir(project);
  const directory = isAbsolute(wikiDir) ? await readSaveDirectory(wikiDir).catch(() => null) : null;
  signal.throwIfAborted();
  const source = await readSaveDirectory(project.path).catch(() => null);
  signal.throwIfAborted();
  const base = { project, wikiDir, directory, source };
  if (!directory) return { ...base, reading: { kind: "absent" }, uncertain: false };
  if (!project.outputPath && (!source || directory.path !== join(source.path, WIKI_DIR))) {
    return { ...base, reading: { kind: "absent" }, uncertain: true };
  }
  const file = await readExact(directory.path, WIKI_POLICY_FILE, MAX_POLICY_BYTES, signal, {
    ...directory, registeredPath: wikiDir,
  }).catch((error: unknown) => {
    if (error instanceof OperationError) return { kind: "unsafe" } as const;
    throw error;
  });
  const after = await readSaveDirectory(wikiDir).catch(() => null);
  signal.throwIfAborted();
  if (!after || !sameSaveDirectory(directory, after) || (file.kind !== "ok" && file.kind !== "missing")) {
    return { ...base, reading: { kind: "unreadable", problem: "Wiki policy could not be checked." }, uncertain: true };
  }
  if (file.kind !== "ok") {
    return { ...base, reading: { kind: "absent" }, uncertain: false };
  }
  try {
    return { ...base, reading: readProjectId(JSON.parse(file.text)), uncertain: false };
  } catch {
    return { ...base, reading: { kind: "corrupt", problem: "Wiki policy is invalid JSON." }, uncertain: false };
  }
}

async function pinMember(
  identity: string,
  checkout: Awaited<ReturnType<typeof readCheckout>>,
  signal: AbortSignal,
): Promise<{ wiki: AskWiki } | { gap: WorkspaceAskGap }> {
  const { project, directory, reading } = checkout;
  signal.throwIfAborted();
  const access = await accessMember({ identity, project }, signal);
  signal.throwIfAborted();
  if (!access.ok) return { gap: access.gap.kind };
  const pin = project.registeredRoot;
  const source = pin === undefined
    ? await readDirectImpactDirectory(access.target.cwd, signal)
    : await readSaveDirectory(access.target.cwd).catch(() => null);
  signal.throwIfAborted();
  if (!source || source === "linked" || !checkout.source || !sameSaveDirectory(source, checkout.source) ||
      pathIdentity(source.path) !== identity ||
      (pin !== undefined && (!pin || pin.path !== source.path ||
        pin.device !== String(source.device) || pin.inode !== String(source.inode)))) {
    return { gap: "checkout-changed" };
  }
  if (!directory || containsPath(directory.path, source.path, { foldCase: false }) ||
      (!project.outputPath && directory.path !== join(source.path, WIKI_DIR))) {
    return { gap: "unsafe-wiki" };
  }
  if (reading.kind !== "valid") return { gap: "project-id-unavailable" };
  return { wiki: { projectId: reading.id, target: access.target, source, wiki: directory } };
}

export async function readAskMembers(
  scope: WorkspaceAskScope,
  signal: AbortSignal,
  options: { recheck?: boolean } = {},
): Promise<ScopedMember[]> {
  return (await readAskScope(scope, signal, options)).members;
}

/**
 * The members a turn in `scope` searches, and the `authority` of the whole
 * Workspace as read now: every member, selected or not, with the Project id
 * it opens under and the physical checkout behind it. One digest for every
 * subset, so the shell can freeze it from the roster it read before a first
 * question, and a rebinding of a shared id outside the subset still counts.
 */
export async function readAskScope(
  scope: WorkspaceAskScope,
  signal: AbortSignal,
  { recheck = false } = {},
): Promise<{ members: ScopedMember[]; authority: string }> {
  const observed = new Map<string, string | null>();
  const readState = async (path: string) => metadataText(await readMetadata(path, MAX_STATE_BYTES, signal));
  const readAuthority = async (path: string) => {
    const file = await readMetadata(path, MAX_STATE_BYTES, signal);
    observed.set(path, file.kind === "ok" ? file.hash : null);
    return metadataText(file);
  };
  const readDefinitionNow = () => readWorkspace(scope.workspaceId, {
    readOnly: true,
    readIndexText: readState,
    readLocated: (location, id) => readDefinition(location, id, async (path) =>
      metadataText(await readMetadata(path, MAX_DEFINITION_BYTES, signal))),
  });
  const workspace = await readDefinitionNow();
  signal.throwIfAborted();
  if (workspace.members.length > MAX_WORKSPACE_MEMBERS ||
      new Set(workspace.members).size !== workspace.members.length) {
    throw new OperationError("conflict", "The Workspace member list cannot be verified.");
  }
  const { projects } = await readRegistry({ readText: readAuthority, identity: "stored" });
  signal.throwIfAborted();
  if (projects.length > MAX_REGISTERED_CHECKOUTS) {
    throw new OperationError("conflict", "The registered checkout limit was exceeded.");
  }
  const checkouts: Awaited<ReturnType<typeof readCheckout>>[] = [];
  for (const project of projects) checkouts.push(await readCheckout(project, signal));
  signal.throwIfAborted();
  // Bindings use the identity the canonical reader resolves today, even for
  // registered checkouts outside this Workspace whose path was repointed.
  const openings = await projectIdOpenings(
    checkouts.map(({ project, source, ...checkout }) => ({
      ...checkout, project: source ? { ...project, canonicalPath: pathIdentity(source.path) } : project,
    })),
    { readStateText: readAuthority },
  );
  const selected = scope.projectIds && new Set(scope.projectIds);
  const found = new Set<string>();
  const memberIds = new Set(workspace.members);
  // A policy beyond the safe read limit may hold a competing id, so an
  // apparent unique match cannot establish where a canonical URL opens.
  const uncertain = checkouts.some((checkout) => checkout.uncertain);
  const members: ScopedMember[] = [];
  const inScope = new Set<ScopedMember>();
  for (const identity of [...memberIds].sort()) {
    signal.throwIfAborted();
    const registered = checkouts.filter(({ project }) => project.canonicalPath === identity);
    const ids = registered.flatMap(({ reading }) => reading.kind === "valid" ? [reading.id] : []);
    for (const id of ids) found.add(id);
    const [checkout] = registered;
    const project = checkout?.project ?? null;
    const projectId = registered.length === 1 ? ids[0] ?? null : null;
    const info: WorkspaceAskMember = {
      memberId: askMemberId(scope.workspaceId, identity),
      projectId,
      name: askPublicText(memberName({ identity, project }) || basename(identity), 120),
      search: "unavailable", gaps: [], pagesListed: null, pagesRead: 0,
      matches: 0, passagesSent: 0, truncated: false,
    };
    const member: ScopedMember = { identity, info };
    members.push(member);
    if (!selected || ids.some((id) => selected.has(id))) inScope.add(member);
    if (registered.length > 1) info.gaps.push("ambiguous-checkout");
    else if (!checkout) info.gaps.push("not-registered");
    else {
      const result = await pinMember(identity, checkout, signal);
      const opening = openings.get(checkout.project.path);
      if ("gap" in result) {
        info.gaps.push(result.gap === "project-id-unavailable" && checkout.uncertain
          ? "canonical-checkout-unverified"
          : result.gap);
      }
      else if (opening?.kind === "ambiguous") info.gaps.push("ambiguous-checkout");
      else if (opening?.kind === "elsewhere") info.gaps.push("opens-elsewhere");
      else if (uncertain || opening?.kind !== "self") info.gaps.push("canonical-checkout-unverified");
      else {
        info.search = "not-searched";
        member.wiki = result.wiki;
      }
    }
  }
  if (selected && [...selected].some((id) => !found.has(id))) {
    throw new AskScopeChangedError("A selected Project id no longer belongs to this Workspace.");
  }
  const authority = askAuthority(members);
  const scoped = members.filter((member) => inScope.has(member));
  if (recheck) {
    const latest = await readDefinitionNow();
    // Retry once against the same snapshot. The resolved openings depend on
    // those bytes, even when the Workspace definition has stayed the same.
    if (!(await authorityStillMatches(observed, signal)) && !(await authorityStillMatches(observed, signal))) {
      throw new OperationError("conflict", "Workspace Ask checkout authority changed.");
    }
    signal.throwIfAborted();
    // Read the definition after the slower checkout checks so an edit during
    // those reads cannot leave a departed member in the publishable set.
    const latestIds = new Set(latest.members);
    return { members: scoped.filter(({ identity }) => latestIds.has(identity)), authority };
  }
  return { members: scoped, authority };
}

export function sameAskWiki(before: AskWiki, after: AskWiki): boolean {
  return before.projectId === after.projectId &&
    before.target.cwd === after.target.cwd && before.target.wikiDir === after.target.wikiDir &&
    sameSaveDirectory(before.source, after.source) && sameSaveDirectory(before.wiki, after.wiki);
}
