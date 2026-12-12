/**
 * Cross-project registry stored at `~/.codewiki/config.json`. Lets one
 * running CodeWiki process serve multiple target codebases via the top-bar
 * project switcher.
 *
 * The registry is small JSON; we read it on every server-side access rather
 * than caching, so a switch performed by one tab is visible to the next
 * request from any tab. Every mutation is a read-modify-write of the whole
 * file, so writes go through `atomicReplace` (unique staging sibling + rename)
 * *and* through a per-process queue plus cross-process directory lock keyed on
 * the config path — see {@link mutateRegistry}. This file gates every request
 * (`resolveAppWikiTarget` → `getCurrentProject` → `loadRegistry`), so an
 * unreadable one must degrade, never throw.
 *
 * A project's identity is its source root, and that identity is *normalized*:
 * paths are stored through {@link storedPath} and looked up through
 * {@link findProject}, which compares under {@link samePath}. Raw string
 * equality would make `C:\Repo`, `C:\repo\` and `C:/Repo/sub/..` three
 * different projects pointing at one directory.
 *
 * A record holds that identity, its name and its wiki location, nothing a
 * feature keeps about the project: that lives in `project-state.ts`, keyed on
 * this identity, so the registry depends on no feature's stored shape.
 */

import { readFile, mkdir, rename, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join, basename, isAbsolute, parse, resolve } from "node:path";
import { homedir } from "node:os";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { OperationError } from "@/lib/outcome";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { containsPath, pathIdentity, samePath } from "@/lib/util/path";
import { processGlobal } from "@/lib/util/process-global";
import { userStateDir, userStateLockDir } from "@/lib/util/user-state";
import { WIKI_DIR } from "../../../bin/wiki-dir.mjs";
import { readSaveDirectory } from "./workspace-location";

export type Project = {
  /**
   * The source root as shown to the user and handed to the coding Agent, in
   * its stored spelling ({@link storedPath}). Identity comparisons use
   * `canonicalPath`, never this.
   */
  path: string;
  /**
   * Real filesystem identity of the source root. Symlinks/junctions are
   * resolved and case is folded where the host filesystem is case-insensitive.
   */
  canonicalPath?: string;
  /** Exact physical checkout at registration. Older records may lack a pin. */
  registeredRoot?: { path: string; device: string; inode: string };
  /** Display name. Defaults to the directory basename. */
  name: string;
  /** ISO-8601 timestamp when this project was added. */
  addedAt: string;
  /**
   * Where the wiki for this project is written. Absent ⇒ the
   * in-repo default `join(path, ".codewiki")`. When present it is the *literal*
   * wiki directory (no nested `.codewiki/`), letting an external repo be
   * documented without writing into it. Machine-local and per-user — it lives
   * here, never in the source repo. Optional so older registries load
   * unchanged.
   */
  outputPath?: string;
};

/**
 * Per-project feature state older registries stored on the record itself:
 * the consolidation marker and personal Planning decisions.
 * It now lives in `project-state.ts`; a record keeps these fields
 * verbatim, untyped, only until that store has migrated them out.
 */
export type LegacyProjectFields = {
  lastConsolidatedPageCount?: unknown;
  lastConsolidatedAt?: unknown;
  planningDecisions?: unknown;
};

export type Registry = {
  projects: Project[];
  /** Absolute path of the currently-targeted project. */
  currentPath: string | null;
};

/**
 * What a project's wiki dir holds, as `GET /api/projects` adds it to each
 * record: the dir it resolves to ({@link effectiveWikiDir}), whether a
 * migration would move it (it holds a wiki CodeWiki wrote), and the Project
 * id its Wiki policy holds, null when it holds none a link could carry. The
 * id is read from the wiki on every ask and never stored here.
 */
export type ProjectWikiState = {
  effectiveWikiDir: string;
  wikiMigratable: boolean;
  projectId: string | null;
  /** Where a link to `projectId` opens on this machine; null when the wiki holds no readable one. */
  projectIdOpens: ProjectIdOpening;
};

/**
 * Where a link to a project's own Project id leads among the registered
 * checkouts: this one, another one that holds the same id and was chosen to
 * serve it, or no one yet because several hold it and none was chosen.
 */
export type ProjectIdOpening =
  | { kind: "self" }
  | { kind: "elsewhere"; path: string }
  | { kind: "ambiguous" }
  | null;

/** What `GET /api/projects` answers: the registry, each project enriched. */
export type EnrichedRegistry = {
  projects: (Project & ProjectWikiState)[];
  currentPath: string | null;
};

// Resolved per call, like every store under the user-state dir, so a moved
// HOME moves the registry with it.
const configPath = () => join(userStateDir(), "config.json");
const registryLockDir = () => userStateLockDir("registry");

// A fresh array each time: mutators push onto `projects`, and a shared one
// would carry a project from one missing registry file into the next.
const emptyRegistry = (): Registry => ({ projects: [], currentPath: null });

async function pathIsDirectory(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isDirectory();
  } catch {
    return false;
  }
}

type ReadRegistryResult = {
  registry: Registry;
  /** Legacy path records or currentPath aliases need a normalized write-back. */
  needsWrite: boolean;
};

type RegistryReadOptions = {
  readText?: (path: string) => Promise<string>;
  identity?: "stored";
};

async function readRaw({ readOnly = false, readText = (path) => readFile(path, "utf8"), identity }: RegistryReadOptions & {
  readOnly?: boolean;
} = {}): Promise<ReadRegistryResult> {
  let text: string;
  try {
    text = await readText(configPath());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { registry: emptyRegistry(), needsWrite: false };
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(text) as Partial<Registry>;
    let needsWrite = false;
    const rawProjects = Array.isArray(parsed.projects) ? parsed.projects : [];
    const projects = rawProjects.flatMap((candidate) => {
      if (
        candidate === null ||
        typeof candidate !== "object" ||
        typeof (candidate as Partial<Project>).path !== "string"
      ) {
        needsWrite = true;
        return [];
      }
      const project = normalizeProjectRecord(candidate as LegacyProject, identity);
      if (
        project.path !== (candidate as Project).path ||
        "displayPath" in candidate ||
        project.canonicalPath !== (candidate as Project).canonicalPath
      ) {
        needsWrite = true;
      }
      return [project];
    });
    const rawCurrentPath =
      typeof parsed.currentPath === "string" ? parsed.currentPath : null;
    const currentProject =
      rawCurrentPath === null || identity === "stored"
        ? undefined
        : findProject({ projects, currentPath: rawCurrentPath }, rawCurrentPath);
    const currentPath = currentProject?.path ?? rawCurrentPath;
    if (currentPath !== rawCurrentPath) needsWrite = true;
    return {
      registry: { projects, currentPath },
      needsWrite,
    };
  } catch {
    if (readOnly) throw new OperationError("conflict", "The project registry cannot be read.");
    // Unparseable registry. Rethrowing here 500s every page render and every
    // API route (`resolveAppWikiTarget` → `loadRegistry`) until the user deletes the
    // file by hand, so keep the bad bytes for forensics and carry on empty —
    // the bootstrap below re-registers the current project immediately.
    await rename(configPath(), `${configPath()}.corrupt-${Date.now()}`).catch(() => {});
    console.warn(
      `codewiki: ${configPath()} was not valid JSON; backed it up and started a fresh registry`,
    );
    return { registry: emptyRegistry(), needsWrite: false };
  }
}

async function writeRaw(registry: Registry): Promise<void> {
  await mkdir(userStateDir(), { recursive: true });
  await atomicReplace(configPath(), JSON.stringify(registry, null, 2));
}

/**
 * The read half of {@link loadRegistry}: the on-disk registry with the
 * first-access bootstrap applied *in memory*. `bootstrapped` says whether that
 * addition still needs persisting, which only {@link loadRegistry} does (and
 * only under the write queue).
 */
async function readBootstrapped(): Promise<{ registry: Registry; needsWrite: boolean }> {
  const { registry: reg, needsWrite } = await readRaw();
  if (reg.projects.length > 0 && reg.currentPath) {
    return { registry: reg, needsWrite };
  }
  const fallback = storedPath(process.env.CODEWIKI_TARGET?.trim() ? process.env.CODEWIKI_TARGET : process.cwd());
  if (!(await pathIsDirectory(fallback))) return { registry: reg, needsWrite };

  const root = await registeredProjectRoot(fallback);
  const bootstrap: Project = {
    path: fallback,
    canonicalPath: pathIdentity(root?.path ?? fallback),
    ...(root && { registeredRoot: root }),
    name: basename(fallback) || "Project",
    addedAt: new Date().toISOString(),
  };
  const already = findProject(reg, fallback);
  return {
    registry: {
      projects: already ? reg.projects : [...reg.projects, bootstrap],
      currentPath: reg.currentPath ?? (already ?? bootstrap).path,
    },
    needsWrite: true,
  };
}

const writes = processGlobal("projects.registry-writes", () => new Map<string, Promise<unknown>>());

/**
 * Wraps the mutation callback and registry write, inside the registry lock:
 * how a caller holds its own leases over a whole cycle.
 */
type HoldDirs = <T>(dirs: readonly string[], work: () => Promise<T>) => Promise<T>;

type MutateRegistryOptions = {
  /** Directories `hold` leases across the mutation callback and registry write. */
  holdDirs?: { dirs: (registry: Registry) => readonly string[]; hold: HoldDirs };
  write?: (registry: Registry) => Promise<void>;
};

/** How to undo, or to complete, the side effect a mutation made beside the registry. */
type MutationJournal = {
  /** Undo it; runs when the registry write (or `finalize`) fails. */
  rollback?: () => Promise<void>;
  /** Complete deferred cleanup once the registry write has succeeded. */
  finalize?: () => Promise<void>;
};

/**
 * Run one whole load-mutate-write cycle as a critical section. Every mutator
 * here rewrites the *entire* file from a snapshot it just read, so two
 * overlapping requests — two tabs adding two projects — would otherwise
 * read the same snapshot and the second write would silently discard the
 * first's change. The read therefore has to happen inside the queued work and
 * cross-process lock, not before either. The Promise queue avoids needless
 * filesystem contention within one server; the directory lock covers a second
 * CodeWiki process using the same machine-local registry.
 *
 * `mutate` throwing skips the write, so a rejected mutation leaves the file as
 * it was and the next queued cycle still runs.
 */
async function mutateRegistry<T>(
  mutate: (reg: Registry, journal: MutationJournal) => T | Promise<T>,
  options: MutateRegistryOptions = {},
): Promise<T> {
  const queue = configPath();
  const prior: Promise<unknown> = writes.get(queue) ?? Promise.resolve();
  const next = prior.catch(() => {}).then(() =>
    withCrossProcessLock(registryLockDir(), async () => {
      const { registry } = await readBootstrapped();
      const before = JSON.parse(JSON.stringify(registry)) as Registry;
      const journal: MutationJournal = {};
      let registryWritten = false;
      let registryWriteAttempted = false;
      let rolledBack = false;
      const rollback = async (): Promise<void> => {
        if (rolledBack) return;
        rolledBack = true;
        await journal.rollback?.();
      };
      const work = async (): Promise<T> => {
        try {
          const result = await mutate(registry, journal);
          registryWriteAttempted = true;
          await (options.write ?? writeRaw)(registry);
          registryWritten = true;
          try {
            await journal.finalize?.();
          } catch (error) {
            await rollback();
            // Restore the registry before surfacing a finalize failure. The
            // source remains authoritative whenever destination cleanup fails.
            await writeRaw(before);
            throw error;
          }
          return result;
        } catch (error) {
          if (!registryWritten) {
            await rollback();
            // A custom writer (or a failure after atomicReplace's publish)
            // may have changed the registry before throwing. Best-effort
            // restore the snapshot while the registry lock is still held;
            // preserve the original error if restoration itself fails.
            if (registryWriteAttempted) await writeRaw(before).catch(() => {});
          }
          throw error;
        }
      };
      if (!options.holdDirs) return work();
      return options.holdDirs.hold(options.holdDirs.dirs(registry), work);
    }),
  );
  writes.set(queue, next);
  try {
    return await next;
  } finally {
    if (writes.get(queue) === next) writes.delete(queue);
  }
}

/**
 * Load the registry, auto-bootstrapping it on first ever access from the
 * CODEWIKI_TARGET env var or `process.cwd()`. This means a fresh `pnpm dev`
 * (no registry file yet) lands the user on the CodeWiki repo with no setup.
 */
export async function loadRegistry(): Promise<Registry> {
  const { registry, needsWrite } = await readBootstrapped();
  if (!needsWrite) return registry;
  // Persist the bootstrap under the write queue, re-deriving it there so this
  // first-access/identity-migration write can't clobber a mutation that landed
  // in between.
  return mutateRegistry((reg) => reg);
}

/** Read the registered projects without bootstrapping, migrating or repairing the registry. */
export async function readRegistry(options: RegistryReadOptions = {}): Promise<Registry> {
  return (await readRaw({ ...options, readOnly: true })).registry;
}

export async function getCurrentProject(): Promise<Project | null> {
  const reg = await loadRegistry();
  if (!reg.currentPath) return null;
  return findProject(reg, reg.currentPath) ?? null;
}

export async function addProject(input: {
  path: string;
  name?: string;
  /** Optional wiki output override. Blank ⇒ in-repo default. */
  outputPath?: string;
}): Promise<Project> {
  if (!input.path) throw new OperationError("bad-request", "path required");
  // Normalize before anything keys on it, so the entry we write and every later
  // lookup agree on one spelling of this directory.
  const path = storedPath(input.path);
  const root = await registeredProjectRoot(path);
  if (!root) throw new OperationError("bad-request", `path is not a directory: ${input.path}`);
  const canonicalPath = pathIdentity(root.path);
  const outputPath = normalizeOutputPath(input.outputPath, path);
  return mutateRegistry((reg) => {
    if (outputPath !== undefined) {
      assertOutputPath(reg, path, outputPath);
    }
    const existing = findProject(reg, path);
    if (existing) {
      if (input.name && input.name !== existing.name) existing.name = input.name;
      if (outputPath !== undefined) existing.outputPath = outputPath;
      return existing;
    }
    const next: Project = {
      path,
      canonicalPath,
      registeredRoot: root,
      name: input.name?.trim() || basename(path) || "Project",
      addedAt: new Date().toISOString(),
      ...(outputPath !== undefined ? { outputPath } : {}),
    };
    reg.projects.push(next);
    if (!reg.currentPath) reg.currentPath = next.path;
    return next;
  });
}

/**
 * The directory this project's wiki is written to and read from:
 * the `outputPath` override when set, else the in-repo `.codewiki/` default.
 */
export function effectiveWikiDir(project: Project): string {
  return project.outputPath ?? join(project.path, WIKI_DIR);
}

/** Look up a registered project by its source root. Null if not registered. */
export async function getProjectByPath(path: string): Promise<Project | null> {
  const reg = await loadRegistry();
  return findProject(reg, path) ?? null;
}

/**
 * Normalize a user-supplied output path: trim, treat blank as "unset"
 * (`undefined`), reject a relative path (it would resolve against the server's
 * cwd unpredictably), and reject one CodeWiki must never own.
 */
function normalizeOutputPath(
  raw: string | null | undefined,
  projectPath: string,
): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!isAbsolute(trimmed)) {
    throw new OperationError("bad-request", `Output path must be absolute: ${trimmed}`);
  }
  assertOwnableOutputPath(trimmed, projectPath);
  return trimmed;
}

/**
 * Hard-refuse an output path CodeWiki must never treat as its own directory.
 * The wiki dir is a directory CodeWiki writes into and, on "Migrate now",
 * relocates *wholesale* (`wiki/store/wiki-dir-migration.ts`). A single
 * mistyped override that names the project root, the user's home dir, a filesystem root — or any ancestor of
 * those — would therefore make the next migrate move that entire tree
 * somewhere else. Recoverable, but never what anyone meant, so it is rejected
 * at the boundary rather than confirmed later. (A UI
 * soft-warning when the path sits inside the source repo; that is a separate
 * surface and is not what this guard does.)
 */
function assertOwnableOutputPath(outputPath: string, projectPath: string): void {
  const resolved = resolve(outputPath);
  if (parse(resolved).root === resolved) {
    throw new OperationError("bad-request", `Output path must not be a filesystem root: ${outputPath}`);
  }
  if (containsPath(resolved, homedir())) {
    throw new OperationError(
      "bad-request",
      `Output path must not be your home directory, or contain it: ${outputPath}`,
    );
  }
  if (containsPath(resolved, projectPath)) {
    throw new OperationError(
      "bad-request",
      `Output path must not be the project root, or contain it: ${outputPath}. ` +
        `Pick a directory CodeWiki can own outright, e.g. ${join(projectPath, WIKI_DIR)}.`,
    );
  }
}

/**
 * The form a project path is *stored* in. `resolve()` collapses `.`/`..`,
 * normalizes separators, and drops a trailing one, so `C:\repo\` and
 * `C:/repo/sub/..` land on the same string. Case is deliberately preserved:
 * this is the path shown in the switcher and handed to the coding Agent, and
 * only {@link pathIdentity} — comparison — folds it.
 */
function storedPath(p: string): string {
  return resolve(p);
}

/** Record the registration's exact directory before computing the registry's folded lookup key. */
async function registeredProjectRoot(path: string): Promise<Project["registeredRoot"]> {
  const root = await readSaveDirectory(path).catch(() => null);
  return root ? { path: root.path, device: String(root.device), inode: String(root.inode) } : undefined;
}

/**
 * A record as an earlier version wrote it: `displayPath` was a second copy of
 * `path`, kept equal to it on every write. Read for its spelling, then dropped.
 */
type LegacyProject = Project & { displayPath?: string };

/** Bring legacy registry entries onto the explicit display/identity contract. */
function normalizeProjectRecord(record: LegacyProject, identity?: "stored"): Project {
  const { displayPath: legacyPath, ...project } = record;
  const path = storedPath(legacyPath ?? project.path);
  const storedRoot = typeof project.registeredRoot?.path === "string" ? project.registeredRoot.path : project.canonicalPath;
  return {
    ...project,
    path,
    canonicalPath: identity === "stored"
      ? pathIdentity(typeof storedRoot === "string" ? storedRoot : path)
      : canonicalProjectPathSync(path, project.canonicalPath),
  };
}

/**
 * Look a project up by its source root, under {@link samePath} rather than
 * string equality. Every registry entry is keyed on a host filesystem path, and
 * the same directory arrives spelled differently all the time: a trailing
 * separator from a shell tab-completion, `C:\Repo` vs `c:\repo` on Windows,
 * `/Users/me/Repo` vs `/Users/me/repo` on default macOS. Comparing raw strings
 * made those *different projects* — a second registry entry pointing at one
 * directory, two wikis writing it, and the per-user state keyed on the
 * project (`project-state.ts`) split across the pair.
 */
function findProject(reg: Registry, path: string): Project | undefined {
  const pathKey = canonicalProjectPathSync(path);
  return reg.projects.find(
    (project) =>
      project.canonicalPath === pathKey ||
      samePath(project.path, path),
  );
}

/**
 * Synchronous lookup of the directory a path reaches now. Registry
 * equality is used inside small in-memory mutations, so resolving the handful
 * of configured roots here keeps every lookup on the same identity seam.
 */
function canonicalProjectPathSync(
  p: string,
  unavailableFallback?: string,
): string {
  const resolved = storedPath(p);
  try {
    return pathIdentity(realpathSync.native(resolved));
  } catch {
    return pathIdentity(unavailableFallback ?? resolved);
  }
}

/**
 * {@link findProject} or throw the "not registered" error every mutator here
 * reports identically.
 */
function requireProject(reg: Registry, path: string): Project {
  const target = findProject(reg, path);
  if (!target) throw new OperationError("not-found", `Project not registered: ${path}`);
  return target;
}

/**
 * Hard-refuse an output path that would collide with another project's
 * effective wiki dir: two projects writing the same directory
 * interleave `index.json`/`.mdx` and silently corrupt both.
 */
function assertOutputPath(reg: Registry, path: string, outputPath: string): void {
  for (const p of reg.projects) {
    if (samePath(p.path, path)) continue;
    if (samePath(effectiveWikiDir(p), outputPath)) {
      throw new OperationError(
        "conflict",
        `Output path collides with project "${p.name}" (${p.path}). ` +
          `Two projects cannot write the same wiki directory.`,
      );
    }
  }
}

/**
 * Records-only repoint: change a project's `outputPath` *without*
 * moving any files. For "I already moved the wiki myself, or I'll regenerate."
 * Blank `outputPath` clears the override (back to the in-repo default). The new
 * dir may be empty — the reader then shows a "not generated here yet" state.
 */
export async function setOutputPath(
  path: string,
  outputPath: string | null,
): Promise<Project> {
  return repointOutput(path, outputPath);
}

/** The wiki move a {@link repointOutput} relocation is asked to make. */
type OutputRelocation = { from: string; to: string };

/**
 * Repoint a project's `outputPath` as one registry transaction. With
 * `relocate`, the destination is checked even when it is the in-repo
 * default, and `relocate` runs inside the transaction, after the output-path
 * guards and before the registry write, from the project's *current*
 * effective wiki dir: whatever it did is rolled back if the write fails and
 * finalized once it succeeds. With `holdDirs`, both directories are leased
 * across all of it. Moving files, and what may be moved, is the wiki layer's
 * (`wiki/store/wiki-dir-migration.ts`); this layer only keeps the record honest.
 */
export async function repointOutput(
  path: string,
  outputPath: string | null,
  options: {
    relocate?: (move: OutputRelocation) => Promise<MutationJournal | void>;
    holdDirs?: HoldDirs;
    /** Test seam for proving registry-write rollback without global mocks. */
    writeRegistry?: (registry: Registry) => Promise<void>;
  } = {},
): Promise<Project> {
  const normalized = normalizeOutputPath(outputPath, path);
  const destination = (project: Project): string =>
    normalized ?? join(project.path, WIKI_DIR);
  const { relocate, holdDirs } = options;
  return mutateRegistry(
    async (reg, journal) => {
      const target = requireProject(reg, path);
      if (relocate) {
        const to = destination(target);
        assertOutputPath(reg, target.path, to);
        const moved = await relocate({ from: effectiveWikiDir(target), to });
        if (moved) Object.assign(journal, moved);
      } else if (normalized !== undefined) {
        assertOutputPath(reg, target.path, normalized);
      }
      if (normalized !== undefined) target.outputPath = normalized;
      else delete target.outputPath;
      return target;
    },
    {
      write: options.writeRegistry,
      ...(holdDirs
        ? {
            holdDirs: {
              dirs: (reg: Registry) => {
                const target = requireProject(reg, path);
                return [effectiveWikiDir(target), destination(target)];
              },
              hold: holdDirs,
            },
          }
        : {}),
    },
  );
}

export async function setCurrentProject(
  path: string,
  validate?: (target: Project, projects: readonly Project[]) => Promise<void>,
): Promise<Project> {
  return mutateRegistry(async (reg) => {
    const target = requireProject(reg, path);
    await validate?.(target, reg.projects);
    // The entry's own spelling, not the caller's: `currentPath` is matched
    // against `projects[].path` by the switcher's client-side render too, and
    // that comparison has no samePath to lean on.
    reg.currentPath = target.path;
    return target;
  });
}

/** The legacy feature fields `path`'s record still carries (see {@link LegacyProjectFields}). */
export async function readLegacyProjectFields(path: string): Promise<LegacyProjectFields> {
  const project = await getProjectByPath(path);
  if (!project) return {};
  const record = project as Project & LegacyProjectFields;
  const fields: LegacyProjectFields = {};
  for (const key of LEGACY_PROJECT_FIELDS) {
    if (record[key] !== undefined) fields[key] = record[key];
  }
  return fields;
}

/** Drop legacy feature fields from `path`'s record once their store holds them. */
export async function dropLegacyProjectFields(
  path: string,
  fields: readonly (keyof LegacyProjectFields)[],
): Promise<void> {
  const project = await getProjectByPath(path);
  const record = project as (Project & LegacyProjectFields) | null;
  if (!record || fields.every((key) => record[key] === undefined)) return;
  await mutateRegistry((reg) => {
    const target = findProject(reg, path) as (Project & LegacyProjectFields) | undefined;
    if (target) for (const key of fields) delete target[key];
  });
}

const LEGACY_PROJECT_FIELDS: readonly (keyof LegacyProjectFields)[] = [
  "lastConsolidatedPageCount",
  "lastConsolidatedAt",
  "planningDecisions",
];

export async function removeProject(path: string): Promise<void> {
  await mutateRegistry((reg) => {
    const remaining = reg.projects.filter((p) => !samePath(p.path, path));
    if (remaining.length === reg.projects.length) return; // not present, no-op
    reg.projects = remaining;
    if (reg.currentPath !== null && samePath(reg.currentPath, path)) {
      reg.currentPath = remaining[0]?.path ?? null;
    }
  });
}
