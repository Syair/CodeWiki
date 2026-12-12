/**
 * Which registered checkout a **Project id** names on this machine.
 *
 * The mapping is derived on every ask and stored nowhere: the id lives in
 * each wiki's **Wiki policy**, so the registry only has to say where the
 * checkouts are. A stored copy would go stale the moment a wiki is cloned,
 * forked or re-registered from a new path, and would be a second place for
 * the id to disagree with itself.
 *
 * App only, like everything that reads the registry: the Live endpoint and
 * the CLI read their one wiki's id through `readWikiProjectId`.
 */

import { readFile } from "node:fs/promises";
import { OperationError } from "@/lib/outcome";
import {
  readProjectState,
  readProjectStateSnapshot,
  updateProjectStateGroup,
  withProjectStateSnapshot,
  type ProjectStateSlot,
} from "@/lib/projects/project-state";
import { effectiveWikiDir, loadRegistry, setCurrentProject, type Project, type ProjectIdOpening } from "@/lib/projects/registry";
import {
  parseProjectId,
  readWikiProjectId,
  type ProjectId,
  type WikiProjectIdReading,
} from "@/lib/wiki/placement/policy";

/** One registered project and what its wiki dir says its Project id is. */
export type ProjectCheckout = {
  project: Project;
  wikiDir: string;
  reading: WikiProjectIdReading;
};

/**
 * Every registered project with its Project id reading, in registry order.
 * A project whose wiki is missing, uninitialised or unreadable is listed with
 * that reading, never dropped, so a caller can say which checkouts it could
 * not ask.
 */
export async function readProjectCheckouts(): Promise<ProjectCheckout[]> {
  const { projects } = await loadRegistry();
  return checkoutsOf(projects);
}

function checkoutsOf(projects: readonly Project[]): Promise<ProjectCheckout[]> {
  return Promise.all(
    projects.map(async (project) => {
      const wikiDir = effectiveWikiDir(project);
      return { project, wikiDir, reading: await readWikiProjectId(wikiDir) };
    }),
  );
}

/**
 * Where a Project id leads. `ambiguous` is an answer, not a failure to be
 * papered over: a copy that kept its id is another checkout of the same
 * project, and only the user knows which one a link meant. It lists every
 * holder so the caller can ask, and it is the one place a stored choice may
 * narrow to `resolved` ({@link bindProjectCheckout}).
 */
export type ProjectIdResolution =
  | { kind: "resolved"; checkout: ProjectCheckout }
  | { kind: "ambiguous"; checkouts: ProjectCheckout[] }
  | { kind: "unknown" };

/**
 * Resolve `id` among `checkouts`. Only a wiki that reads the id as valid
 * holds it. Neither the app's current project nor the list's order ever
 * breaks a tie.
 */
export function resolveProjectId(
  id: ProjectId,
  checkouts: readonly ProjectCheckout[],
): ProjectIdResolution {
  const holders = checkouts.filter(
    ({ reading }) => reading.kind === "valid" && reading.id === id,
  );
  const [only] = holders;
  if (only === undefined) return { kind: "unknown" };
  return holders.length === 1
    ? { kind: "resolved", checkout: only }
    : { kind: "ambiguous", checkouts: holders };
}

/**
 * The user's answer to an `ambiguous` resolution: "on this machine, links to
 * this Project id open this checkout". Machine-local and per-user, so it is
 * project state and never **Wiki policy**. It records the id it was given
 * for: a checkout whose wiki later takes another id (a fork) is not bound to
 * the new one by an old answer.
 */
type CheckoutBinding = { projectId: ProjectId | null };

const BINDING: ProjectStateSlot<CheckoutBinding> & { legacy?: never } = {
  name: "projectIdBinding",
  parse: (raw) => {
    if (raw === null || typeof raw !== "object") return undefined;
    const stored: unknown = (raw as { projectId?: unknown }).projectId;
    if (stored === null) return { projectId: null };
    const projectId = parseProjectId(stored);
    return projectId ? { projectId } : undefined;
  },
};

async function isBoundTo(id: ProjectId, checkout: ProjectCheckout): Promise<boolean> {
  return (await readProjectState(checkout.project.path, BINDING))?.projectId === id;
}

/**
 * {@link resolveProjectId} over the registry as it is now, narrowed by the
 * user's binding where several checkouts hold `id`. A binding narrows only to
 * a checkout that still holds the id, and only when exactly one is bound: two
 * bound checkouts are as ambiguous as none.
 */
export async function resolveRegisteredProjectId(id: ProjectId): Promise<ProjectIdResolution> {
  return narrowByBinding(id, resolveProjectId(id, await readProjectCheckouts()));
}

/** A user-facing default selection must lead to the displayed checkout.
 * Lock in the same order as binding changes, then read the live registry
 * inside its own write lease. Neither action changes the other choice. */
export async function selectOpenableDefault(path: string): Promise<Project> {
  return withProjectStateSnapshot(BINDING, read =>
    setCurrentProject(path, async (target, projects) => {
      const checkouts = await checkoutsOf(projects);
      const reading = checkouts.find(c => c.project === target)?.reading;
      if (reading?.kind === "absent") return;
      if (reading?.kind !== "valid") {
        throw new OperationError("conflict", "Could not check this checkout's Project id. The default was left unchanged.");
      }
      const opening = await narrowByBinding(reading.id, resolveProjectId(reading.id, checkouts),
        async (id, checkout) => read(checkout.project)?.projectId === id);
      if (opening.kind !== "resolved" || opening.checkout.project !== target) {
        const reason = opening.kind === "resolved" ? `Links open ${opening.checkout.project.path}.` : "Several checkouts share this Project id.";
        throw new OperationError("conflict", `${reason} Choose the checkout for links first. The default was left unchanged.`);
      }
    }));
}

async function narrowByBinding(
  id: ProjectId,
  resolution: ProjectIdResolution,
  hasBinding = isBoundTo,
): Promise<ProjectIdResolution> {
  if (resolution.kind !== "ambiguous") return resolution;
  const flags = await Promise.all(resolution.checkouts.map((checkout) => hasBinding(id, checkout)));
  const bound = resolution.checkouts.filter((_, index) => flags[index]);
  const [only] = bound;
  return only !== undefined && bound.length === 1 ? { kind: "resolved", checkout: only } : resolution;
}

/** One registry and binding snapshot per validation pass. Never share it across requests. */
function resolverFor(checkouts: readonly ProjectCheckout[], readStateText = (path: string) => readFile(path, "utf8")) {
  const holders = new Map<ProjectId, ProjectCheckout[]>();
  for (const checkout of checkouts) {
    if (checkout.reading.kind !== "valid") continue;
    const { id } = checkout.reading;
    const group = holders.get(id) ?? [];
    group.push(checkout);
    holders.set(id, group);
  }
  let bindings: ReturnType<typeof readProjectStateSnapshot<CheckoutBinding>> | undefined;
  const hasBinding = async (id: ProjectId, checkout: ProjectCheckout) => {
    bindings ??= readProjectStateSnapshot(BINDING, readStateText);
    return (await bindings)(checkout.project)?.projectId === id;
  };
  const resolutions = new Map<ProjectId, Promise<ProjectIdResolution>>();
  return (id: ProjectId) => {
    let resolution = resolutions.get(id);
    if (!resolution) {
      resolution = narrowByBinding(id, resolveProjectId(id, holders.get(id) ?? []), hasBinding);
      resolutions.set(id, resolution);
    }
    return resolution;
  };
}

export function registeredProjectResolver() {
  let pass: Promise<ReturnType<typeof resolverFor>> | undefined;
  return async (id: ProjectId) => {
    pass ??= readProjectCheckouts().then((checkouts) => resolverFor(checkouts));
    return (await pass)(id);
  };
}

/**
 * Where a link to each checkout's own Project id opens, keyed by its
 * registered path, resolved as a `/p/<id>` request is. A link that names one
 * checkout's id can open another, which holds the same id and was chosen to
 * serve it, so a caller offering "open this project" by its id checks this
 * first rather than trusting the id.
 */
export async function projectIdOpenings(
  checkouts: readonly ProjectCheckout[],
  options?: { readStateText: (path: string) => Promise<string> },
): Promise<Map<string, ProjectIdOpening>> {
  const openings = new Map<string, ProjectIdOpening>();
  const resolve = resolverFor(checkouts, options?.readStateText);
  for (const checkout of checkouts) {
    const { path } = checkout.project;
    if (checkout.reading.kind !== "valid") {
      openings.set(path, null);
      continue;
    }
    const resolution = await resolve(checkout.reading.id);
    openings.set(
      path,
      resolution.kind === "resolved"
        ? resolution.checkout.project.path === path
          ? { kind: "self" }
          : { kind: "elsewhere", path: resolution.checkout.project.path }
        : resolution.kind === "ambiguous"
          ? { kind: "ambiguous" }
          : null,
    );
  }
  return openings;
}

/**
 * The members, by registry identity, whose own checkout a link by their
 * Project id opens here (COD-303). Two members that share an id can both be
 * in one Workspace; only the one the id resolves to, binding included, may
 * be linked by it, so this answers per checkout, never per id.
 */
export async function openableMemberIdentities(
  members: readonly { identity: string; project: { path: string } | null }[],
  checkouts?: readonly ProjectCheckout[],
): Promise<string[]> {
  const read = checkouts ?? (await readProjectCheckouts());
  const openings = await projectIdOpenings(read);
  return members.flatMap((member) =>
    member.project && openings.get(member.project.path)?.kind === "self" ? [member.identity] : [],
  );
}

/**
 * Bind `id` to the registered checkout at `path`, releasing any other
 * checkout bound to it. Refused when that checkout's wiki does not hold `id`:
 * a binding answers "which of the holders", and never makes a holder.
 *
 * Publish every holder's choice together. A browser carries the checkout
 * the person saw (null for the initial chooser), so an older confirmation
 * cannot silently undo another tab's choice.
 */
export async function bindProjectCheckout(
  id: ProjectId,
  path: string,
  expectedPath?: string | null,
): Promise<ProjectCheckout> {
  return updateProjectStateGroup(BINDING, async read => {
    const resolution = resolveProjectId(id, await readProjectCheckouts());
    const holders =
      resolution.kind === "resolved"
        ? [resolution.checkout]
        : resolution.kind === "ambiguous"
          ? resolution.checkouts
          : [];
    const chosen = holders.find(checkout => checkout.project.path === path);
    if (!chosen) {
      throw new OperationError(
        "not-found",
        `No registered project at ${path} holds Project id ${id}.`,
      );
    }
    const prior = holders.filter(checkout => read(checkout.project)?.projectId === id);
    const previous = prior.length === 1 ? prior[0]!.project.path : null;
    if (expectedPath !== undefined && (holders.length < 2 || previous !== expectedPath)) {
      throw new OperationError("conflict", "The checkout choice changed. Reload to review which checkout opens now.");
    }
    const changes = new Map<Project, CheckoutBinding>();
    for (const old of prior) changes.set(old.project, { projectId: null });
    changes.set(chosen.project, { projectId: id });
    return { changes, result: chosen };
  });
}
