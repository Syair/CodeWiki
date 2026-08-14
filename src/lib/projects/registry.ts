/**
 * Cross-project registry stored at `~/.codewiki/config.json`. Lets one
 * running CodeWiki process serve multiple target codebases via the top-bar
 * project switcher (ADR-0009).
 *
 * The registry is small JSON; we read it on every server-side access rather
 * than caching, so a switch performed by one tab is visible to the next
 * request from any tab. Every mutation is a read-modify-write of the whole
 * file, so writes go through `atomicReplace` (unique staging sibling + rename)
 * *and* through a per-process queue plus cross-process directory lock keyed on
 * the config path — see {@link mutateRegistry}. This file gates every request
 * (`getTargetCwd` → `loadRegistry`), so an unreadable one must degrade, never
 * throw.
 *
 * A project's identity is its source root, and that identity is *normalized*:
 * paths are stored through {@link storedPath} and looked up through
 * {@link findProject}, which compares under {@link samePath}. Raw string
 * equality would make `C:\Repo`, `C:\repo\` and `C:/Repo/sub/..` three
 * different projects pointing at one directory.
 */

import {
  readFile,
  mkdir,
  rename,
  realpath,
  stat,
  readdir,
  cp,
  rm,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, basename, isAbsolute, dirname, parse, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { atomicReplace } from "@/lib/wiki/atomic-file";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { ROUTING_MAP_FILE, WIKI_DIR } from "@/lib/wiki/layout";
import { withExpandLocks } from "@/lib/wiki/expand-lock";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";
import type { PlanningDecision } from "@/lib/wiki/planning-decisions";

export type Project = {
  /**
   * Back-compatible source-root interface. Always equal to `displayPath`;
   * callers may keep using `path` while identity comparisons use
   * `canonicalPath`.
   */
  path: string;
  /** Normalized path shown to the user and handed to the coding Agent. */
  displayPath?: string;
  /**
   * Real filesystem identity of the source root. Symlinks/junctions are
   * resolved and case is folded where the host filesystem is case-insensitive.
   */
  canonicalPath?: string;
  /** Display name. Defaults to the directory basename. */
  name: string;
  /** ISO-8601 timestamp when this project was added. */
  addedAt: string;
  /**
   * Where the wiki for this project is written (ADR-0023). Absent ⇒ the
   * in-repo default `join(path, ".codewiki")`. When present it is the *literal*
   * wiki directory (no nested `.codewiki/`), letting an external repo be
   * documented without writing into it. Machine-local and per-user, like the
   * fields below — it lives here, never in the source repo. Optional so older
   * registries load unchanged.
   */
  outputPath?: string;
  /**
   * Per-user "Monday catch-up" baseline (ADR-0012): the commit the user last
   * marked reviewed. The catch-up delta is HEAD vs. this. Personal and
   * machine-local — it lives here, never in the repo's committed `.codewiki/`.
   * Optional so registries written before catch-up load unchanged.
   */
  lastReviewedSha?: string;
  /** ISO-8601 timestamp of the last "Mark as caught up" action. */
  lastReviewedAt?: string;
  /**
   * Per-user review-queue dismissals (ADR-0021): the ids of autonomously-grown
   * pages this user has *accepted* from the catch-up review queue. Personal and
   * machine-local, like the baseline above — never a committed frontmatter
   * stamp. Coupled to the baseline: "Mark as caught up" advances
   * `lastReviewedSha` and clears this set (everything before the baseline is
   * hidden anyway), so it stays bounded. Optional; older registries load
   * unchanged.
   */
  reviewedPageIds?: string[];
  /**
   * Identity snapshot captured by the last bulk "Mark as caught up" action.
   * Unlike `reviewedPageIds` (individual dismissals), this keeps existing
   * pages out of the queue when a writer refreshes their generated timestamp.
   * Values are immutable page ids, with `slug:<slug>` for pre-migration pages
   * that have no id. Optional so older registries load unchanged.
   */
  reviewQueueBaselineIds?: string[];
  /**
   * Accumulation marker for consolidation (ADR-0015): the total page count at
   * the last consolidation. "Pages added since" = current count − this, which
   * drives the on-open "time to consolidate" prompt. Optional; older
   * registries load unchanged.
   */
  lastConsolidatedPageCount?: number;
  /** ISO-8601 timestamp of the last consolidation. */
  lastConsolidatedAt?: string;
  /** Explicit personal Planning feedback; machine-local and never committed. */
  planningDecisions?: PlanningDecision[];
};

export type Registry = {
  projects: Project[];
  /** Absolute path of the currently-targeted project. */
  currentPath: string | null;
};

const CONFIG_DIR = join(homedir(), ".codewiki");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");
const REGISTRY_LOCK_DIR = join(CONFIG_DIR, ".locks", "registry");

const EMPTY: Registry = { projects: [], currentPath: null };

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

async function readRaw(): Promise<ReadRegistryResult> {
  let text: string;
  try {
    text = await readFile(CONFIG_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { registry: { ...EMPTY }, needsWrite: false };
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
      const project = normalizeProjectRecord(candidate as Project);
      if (
        project.path !== (candidate as Project).path ||
        project.displayPath !== (candidate as Project).displayPath ||
        project.canonicalPath !== (candidate as Project).canonicalPath
      ) {
        needsWrite = true;
      }
      return [project];
    });
    const rawCurrentPath =
      typeof parsed.currentPath === "string" ? parsed.currentPath : null;
    const currentProject =
      rawCurrentPath === null
        ? undefined
        : findProject({ projects, currentPath: rawCurrentPath }, rawCurrentPath);
    const currentPath = currentProject?.path ?? rawCurrentPath;
    if (currentPath !== rawCurrentPath) needsWrite = true;
    return {
      registry: { projects, currentPath },
      needsWrite,
    };
  } catch {
    // Unparseable registry. Rethrowing here 500s every page render and every
    // API route (`getTargetCwd` → `loadRegistry`) until the user deletes the
    // file by hand, so keep the bad bytes for forensics and carry on empty —
    // the bootstrap below re-registers the current project immediately.
    await rename(CONFIG_PATH, `${CONFIG_PATH}.corrupt-${Date.now()}`).catch(() => {});
    console.warn(
      `codewiki: ${CONFIG_PATH} was not valid JSON; backed it up and started a fresh registry`,
    );
    return { registry: { ...EMPTY }, needsWrite: false };
  }
}

async function writeRaw(registry: Registry): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await atomicReplace(CONFIG_PATH, JSON.stringify(registry, null, 2));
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
  const fallback = storedPath(process.env.CODEWIKI_TARGET ?? process.cwd());
  if (!(await pathIsDirectory(fallback))) return { registry: reg, needsWrite };

  const bootstrap: Project = {
    path: fallback,
    displayPath: fallback,
    canonicalPath: await canonicalProjectPath(fallback),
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

const writes = new Map<string, Promise<unknown>>();

type MutateRegistryOptions = {
  /** Wiki leases held across the mutation callback and registry write. */
  lockDirs?: (registry: Registry) => readonly string[];
  lockWaitMs?: number;
  write?: (registry: Registry) => Promise<void>;
};

type MutationJournal = {
  rollback?: () => Promise<void>;
  finalize?: () => Promise<void>;
};

/**
 * Run one whole load-mutate-write cycle as a critical section. Every mutator
 * here rewrites the *entire* file from a snapshot it just read, so two
 * overlapping requests — two tabs, two review-queue Accepts — would otherwise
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
  const prior: Promise<unknown> = writes.get(CONFIG_PATH) ?? Promise.resolve();
  const next = prior.catch(() => {}).then(() =>
    withCrossProcessLock(REGISTRY_LOCK_DIR, async () => {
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
      if (!options.lockDirs) return work();
      const locked = await withExpandLocks(options.lockDirs(registry), work, {
        waitMs: options.lockWaitMs,
      });
      if (!locked.ok) {
        throw new Error("A wiki generation is in progress; try again when it finishes.");
      }
      return locked.value;
    }),
  );
  writes.set(CONFIG_PATH, next);
  try {
    return await next;
  } finally {
    if (writes.get(CONFIG_PATH) === next) writes.delete(CONFIG_PATH);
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

export async function getCurrentProject(): Promise<Project | null> {
  const reg = await loadRegistry();
  if (!reg.currentPath) return null;
  return findProject(reg, reg.currentPath) ?? null;
}

export async function addProject(input: {
  path: string;
  name?: string;
  /** Optional wiki output override (ADR-0023). Blank ⇒ in-repo default. */
  outputPath?: string;
}): Promise<Project> {
  if (!input.path) throw new Error("path required");
  if (!(await pathIsDirectory(input.path))) {
    throw new Error(`path is not a directory: ${input.path}`);
  }
  // Normalize before anything keys on it, so the entry we write and every later
  // lookup agree on one spelling of this directory.
  const path = storedPath(input.path);
  const canonicalPath = await canonicalProjectPath(path);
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
      displayPath: path,
      canonicalPath,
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
 * The directory this project's wiki is written to and read from (ADR-0023):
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
 * cwd unpredictably — ADR-0023), and reject one CodeWiki must never own.
 */
function normalizeOutputPath(
  raw: string | null | undefined,
  projectPath: string,
): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!isAbsolute(trimmed)) {
    throw new Error(`Output path must be absolute: ${trimmed}`);
  }
  assertOwnableOutputPath(trimmed, projectPath);
  return trimmed;
}

/**
 * Hard-refuse an output path CodeWiki must never treat as its own directory.
 * The wiki dir is a directory CodeWiki writes into and, on "Migrate now",
 * relocates *wholesale* (`moveDir`). A single mistyped override that names the
 * project root, the user's home dir, a filesystem root — or any ancestor of
 * those — would therefore make the next migrate move that entire tree
 * somewhere else. Recoverable, but never what anyone meant, so it is rejected
 * at the boundary rather than confirmed later. (ADR-0023 also asks for a UI
 * soft-warning when the path sits inside the source repo; that is a separate
 * surface and is not what this guard does.)
 */
function assertOwnableOutputPath(outputPath: string, projectPath: string): void {
  const resolved = resolve(outputPath);
  if (parse(resolved).root === resolved) {
    throw new Error(`Output path must not be a filesystem root: ${outputPath}`);
  }
  if (containsPath(resolved, homedir())) {
    throw new Error(
      `Output path must not be your home directory, or contain it: ${outputPath}`,
    );
  }
  if (containsPath(resolved, projectPath)) {
    throw new Error(
      `Output path must not be the project root, or contain it: ${outputPath}. ` +
        `Pick a directory CodeWiki can own outright, e.g. ${join(projectPath, WIKI_DIR)}.`,
    );
  }
}

/**
 * Whether the host filesystem is case-insensitive. Windows and default macOS
 * (APFS/HFS+) treat `…/Wiki` and `…/wiki` as the SAME directory; most Linux
 * filesystems do not. We key off the OS rather than probing, because the paths
 * we compare often don't exist yet (a redirect targets a not-yet-created dir).
 */
const CASE_INSENSITIVE_FS =
  process.platform === "win32" || process.platform === "darwin";

/**
 * Canonical form of a path for *equality comparison* (ADR-0023). `resolve()`
 * normalizes separators and `.`/`..` but not case, so on a case-insensitive
 * volume two paths that name the same directory can compare unequal. Fold case
 * there. The fold is conservative — on a case-sensitive volume that happens to
 * be mounted on macOS it may over-match — but a false collision (we refuse a
 * redirect) is far safer than a missed one (two wikis silently corrupt a dir).
 */
function canonicalPath(p: string): string {
  const resolved = resolve(p);
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

/** Whether two paths refer to the same directory on this platform. */
export function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

/**
 * The form a project path is *stored* in. `resolve()` collapses `.`/`..`,
 * normalizes separators, and drops a trailing one, so `C:\repo\` and
 * `C:/repo/sub/..` land on the same string. Case is deliberately preserved:
 * this is the path shown in the switcher and handed to the coding Agent, and
 * only {@link canonicalPath} — comparison — folds it.
 */
function storedPath(p: string): string {
  return resolve(p);
}

/**
 * Resolve the identity of an existing project root through the host filesystem.
 * `realpath` collapses symlinks on POSIX and junctions on Windows. If a
 * previously registered path is temporarily unavailable (for example, an
 * unmounted drive), retain its normalized spelling so the registry still
 * loads and the UI can let the user repair or remove it.
 */
async function canonicalProjectPath(p: string): Promise<string> {
  const resolved = storedPath(p);
  const physical = await realpath(resolved).catch(() => resolved);
  return canonicalPath(physical);
}

/** Bring legacy registry entries onto the explicit display/identity contract. */
function normalizeProjectRecord(project: Project): Project {
  const displayPath = storedPath(project.displayPath ?? project.path);
  return {
    ...project,
    path: displayPath,
    displayPath,
    canonicalPath: canonicalProjectPathSync(
      displayPath,
      project.canonicalPath,
    ),
  };
}

/**
 * Look a project up by its source root, under {@link samePath} rather than
 * string equality. Every registry entry is keyed on a host filesystem path, and
 * the same directory arrives spelled differently all the time: a trailing
 * separator from a shell tab-completion, `C:\Repo` vs `c:\repo` on Windows,
 * `/Users/me/Repo` vs `/Users/me/repo` on default macOS. Comparing raw strings
 * made those *different projects* — a second registry entry pointing at one
 * directory, two wikis writing it, and per-user state (catch-up baseline,
 * reviewed pages, planning decisions) split across the pair.
 */
function findProject(reg: Registry, path: string): Project | undefined {
  const pathKey = canonicalProjectPathSync(path);
  return reg.projects.find(
    (project) =>
      project.canonicalPath === pathKey ||
      samePath(project.displayPath ?? project.path, path),
  );
}

/**
 * Synchronous lookup counterpart to {@link canonicalProjectPath}. Registry
 * equality is used inside small in-memory mutations, so resolving the handful
 * of configured roots here keeps every lookup on the same identity seam.
 */
function canonicalProjectPathSync(
  p: string,
  unavailableFallback?: string,
): string {
  const resolved = storedPath(p);
  try {
    return canonicalPath(realpathSync.native(resolved));
  } catch {
    return canonicalPath(unavailableFallback ?? resolved);
  }
}

/**
 * {@link findProject} or throw the "not registered" error every mutator here
 * reports identically.
 */
function requireProject(reg: Registry, path: string): Project {
  const target = findProject(reg, path);
  if (!target) throw new Error(`Project not registered: ${path}`);
  return target;
}

/** Whether `ancestor` *is* `descendant` or contains it, under {@link canonicalPath}. */
function containsPath(ancestor: string, descendant: string): boolean {
  const a = canonicalPath(ancestor);
  const d = canonicalPath(descendant);
  if (a === d) return true;
  return d.startsWith(a.endsWith(sep) ? a : a + sep);
}

/**
 * Hard-refuse an output path that would collide with another project's
 * effective wiki dir (ADR-0023): two projects writing the same directory
 * interleave `index.json`/`.mdx` and silently corrupt both.
 */
function assertOutputPath(reg: Registry, path: string, outputPath: string): void {
  for (const p of reg.projects) {
    if (samePath(p.path, path)) continue;
    if (samePath(effectiveWikiDir(p), outputPath)) {
      throw new Error(
        `Output path collides with project "${p.name}" (${p.path}). ` +
          `Two projects cannot write the same wiki directory.`,
      );
    }
  }
}

/** Whether `dir` exists and contains at least one entry. */
async function dirHasContent(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

/** Page-file extension, mirroring `layout.ts`'s `<slug>.mdx` convention. */
const PAGE_EXT = ".mdx";

/**
 * Every top-level name CodeWiki mints inside a wiki dir: the routing map, the
 * `.mdx` pages, the dot-prefixed artifacts and runtime state (`.survey.md`,
 * `.clusters.json`, `.locks/`, `.cache/` — all declared in `layout.ts`), and
 * `atomicReplace` staging siblings a kill may have orphaned.
 */
function isWikiArtifact(name: string): boolean {
  return (
    name === ROUTING_MAP_FILE ||
    name.startsWith(".") ||
    name.endsWith(PAGE_EXT) ||
    name.endsWith(".tmp")
  );
}

/**
 * Whether `dir` holds a wiki CodeWiki wrote, and may therefore move. Nothing
 * validates that a project's `outputPath` names a directory CodeWiki created —
 * `setOutputPath` is a records-only repoint — yet `migrateOutput` relocates
 * whatever it names. So ownership is established from the contents: a routing
 * map is present, or every entry is a wiki artifact and at least one is a page.
 */
async function looksLikeWiki(dir: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return false;
  }
  if (entries.includes(ROUTING_MAP_FILE)) return true;
  return entries.some((name) => name.endsWith(PAGE_EXT)) && entries.every(isWikiArtifact);
}

export type MigrationFs = {
  mkdir: typeof mkdir;
  rename: typeof rename;
  cp: typeof cp;
  rm: typeof rm;
};

const defaultMigrationFs: MigrationFs = { mkdir, rename, cp, rm };

type DirectoryMove = {
  /** Undo the move; source remains authoritative after a failed transaction. */
  rollback: () => Promise<void>;
  /** Complete deferred source cleanup after registry persistence succeeds. */
  finalize: () => Promise<void>;
};

async function restoreEmptyDestination(
  dest: string,
  existed: boolean,
  fs: MigrationFs,
): Promise<void> {
  if (!existed) return;
  await fs.mkdir(dest, { recursive: true });
}

/** Move a directory, falling back to staged copy+remove across filesystems. */
async function moveDir(
  src: string,
  dest: string,
  fs: MigrationFs = defaultMigrationFs,
): Promise<DirectoryMove> {
  await fs.mkdir(dirname(dest), { recursive: true });
  const destinationExisted = await pathExists(dest);
  if (destinationExisted) {
    // migrateOutput has already rejected non-empty destinations. Removing an
    // empty one lets rename install the source atomically while preserving the
    // ability to recreate that empty directory if the transaction rolls back.
    // Re-check here as well: an unrelated writer could populate the directory
    // between validation and this move, and migration must never clobber it.
    if (!(await pathIsDirectory(dest))) {
      throw new Error(`Destination already exists: ${dest}.`);
    }
    if (await dirHasContent(dest)) {
      throw new Error(`Destination is not empty: ${dest}.`);
    }
    await fs.rm(dest, { recursive: true, force: true });
  }
  try {
    await fs.rename(src, dest);
    return {
      rollback: async () => {
        if (await pathExists(src)) return;
        await fs.rename(dest, src);
        await restoreEmptyDestination(dest, destinationExisted, fs);
      },
      finalize: async () => {},
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      // Copy to a private sibling first. Until the final same-filesystem
      // rename, readers see neither a partial destination nor a split tree.
      const staging = join(
        dirname(dest),
        `.${basename(dest)}.migration-${randomUUID()}`,
      );
      try {
        await fs.cp(src, staging, { recursive: true });
        await fs.rename(staging, dest);
      } catch (copyError) {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
        await restoreEmptyDestination(dest, destinationExisted, fs).catch(() => {});
        throw copyError;
      }
      const tombstone = join(
        dirname(src),
        `.${basename(src)}.migration-${randomUUID()}`,
      );
      try {
        await fs.rename(src, tombstone);
      } catch (tombstoneError) {
        await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
        await restoreEmptyDestination(dest, destinationExisted, fs).catch(() => {});
        throw tombstoneError;
      }
      return {
        rollback: async () => {
          await fs.rm(dest, { recursive: true, force: true });
          await fs.rename(tombstone, src);
          await restoreEmptyDestination(dest, destinationExisted, fs);
        },
        finalize: async () => {
          // The destination is committed and the tombstone is no longer part
          // of the registry's effective wiki path. Cleanup is best effort: a
          // hidden tombstone is safer than deleting the only complete source
          // copy after a successful registry commit.
          await fs.rm(tombstone, { recursive: true, force: true }).catch(() => {});
        },
      };
    }
    await restoreEmptyDestination(dest, destinationExisted, fs).catch(() => {});
    throw err;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Records-only repoint (ADR-0023): change a project's `outputPath` *without*
 * moving any files. For "I already moved the wiki myself, or I'll regenerate."
 * Blank `outputPath` clears the override (back to the in-repo default). The new
 * dir may be empty — the reader then shows a "not generated here yet" state.
 */
export async function setOutputPath(
  path: string,
  outputPath: string | null,
): Promise<Project> {
  const normalized = normalizeOutputPath(outputPath, path);
  return mutateRegistry((reg) => {
    const target = requireProject(reg, path);
    if (normalized !== undefined) assertOutputPath(reg, target.path, normalized);
    if (normalized !== undefined) target.outputPath = normalized;
    else delete target.outputPath;
    return target;
  });
}

/**
 * Migrate the wiki (ADR-0023): move the project's current wiki directory to a
 * new location, then repoint `outputPath`. Self-contained — the source is the
 * project's *current* effective wiki dir, so it never depends on a prior
 * `setOutputPath`. A blank `outputPath` migrates back to the in-repo default.
 *
 * Guards: the destination must not be the same as the source, must be empty if
 * it exists, must not collide with another project, and the source must have
 * content, look like a wiki CodeWiki owns, and not be mid-generation.
 */
export async function migrateOutput(
  path: string,
  outputPath: string | null,
  options: {
    fs?: Partial<MigrationFs>;
    lockWaitMs?: number;
    /** Test seam for proving registry-write rollback without global mocks. */
    writeRegistry?: (registry: Registry) => Promise<void>;
  } = {},
): Promise<Project> {
  const normalized = normalizeOutputPath(outputPath, path);
  const fs: MigrationFs = { ...defaultMigrationFs, ...options.fs };
  return mutateRegistry(
    async (reg, journal) => {
      const target = requireProject(reg, path);

      const dest = normalized ?? join(target.path, WIKI_DIR);
      assertOutputPath(reg, target.path, dest);

      const src = effectiveWikiDir(target);
      if (!samePath(src, dest)) {
        if (!(await dirHasContent(src))) {
          throw new Error(`Nothing to migrate: ${src} is empty.`);
        }
        if (!(await looksLikeWiki(src))) {
          throw new Error(
            `Refusing to migrate ${src}: it does not hold a CodeWiki wiki ` +
              `(no ${ROUTING_MAP_FILE} and no ${PAGE_EXT} pages, or files CodeWiki ` +
              `did not write). Migrate moves the whole directory, so point the ` +
              `output path at the wiki itself, or repoint it without moving.`,
          );
        }
        // Preserve the historical allowance for an empty directory while
        // refusing files or directories that could contain user data.
        if ((await pathExists(dest)) && !(await pathIsDirectory(dest))) {
          throw new Error(`Destination already exists: ${dest}.`);
        }
        if (await dirHasContent(dest)) {
          throw new Error(`Destination is not empty: ${dest}.`);
        }
        const moved = await moveDir(src, dest, fs);
        journal.rollback = moved.rollback;
        journal.finalize = moved.finalize;
      }

      if (normalized !== undefined) target.outputPath = normalized;
      else delete target.outputPath;
      return target;
    },
    {
      lockWaitMs: options.lockWaitMs,
      write: options.writeRegistry,
      lockDirs: (reg) => {
        const target = requireProject(reg, path);
        const dest = normalized ?? join(target.path, WIKI_DIR);
        return [effectiveWikiDir(target), dest];
      },
    },
  );
}

export async function setCurrentProject(path: string): Promise<Project> {
  return mutateRegistry((reg) => {
    const target = requireProject(reg, path);
    // The entry's own spelling, not the caller's: `currentPath` is matched
    // against `projects[].path` by the switcher's client-side render too, and
    // that comparison has no samePath to lean on.
    reg.currentPath = target.path;
    return target;
  });
}

/**
 * Advance a project's catch-up baseline (ADR-0012) to `sha` and stamp the
 * review time. The identity snapshot is captured in the same registry write:
 * callers may provide the page identities they read at the action boundary;
 * the compatibility path derives them under the wiki generation lock. The
 * granular reviewed-set is then cleared because the snapshot supersedes it.
 * No-op-throws if the project isn't registered.
 */
export async function markReviewed(
  path: string,
  sha: string,
  baselineIds?: readonly string[],
): Promise<Project> {
  let captured = baselineIds === undefined ? undefined : [...baselineIds];
  return mutateRegistry(
    async (reg) => {
      const target = requireProject(reg, path);
      if (captured === undefined) {
        const pages = await loadWikiPages(effectiveWikiDir(target));
        captured = pages.map((page) => page.id ?? `slug:${page.slug}`);
      }
      target.lastReviewedSha = sha;
      target.lastReviewedAt = new Date().toISOString();
      target.reviewQueueBaselineIds = [...new Set(captured)];
      delete target.reviewedPageIds; // bulk-accept clears granular dismissals
      return target;
    },
    {
      // The optional no-argument snapshot reads the wiki while holding the
      // generation lock, so a concurrent writer cannot split the baseline.
      lockDirs: (reg) => [effectiveWikiDir(requireProject(reg, path))],
    },
  );
}

/**
 * Read the per-user review-queue dismissals for a project (ADR-0021). Empty
 * array when the project isn't registered or has dismissed nothing.
 */
export async function getReviewedPageIds(path: string): Promise<string[]> {
  const reg = await loadRegistry();
  return findProject(reg, path)?.reviewedPageIds ?? [];
}

/**
 * Record that the user accepted (dismissed) a grown page from the review queue
 * (ADR-0021) by adding its id to the per-user reviewed-set. Idempotent. Throws
 * if the project isn't registered.
 */
export async function markPageReviewed(
  path: string,
  pageId: string,
): Promise<Project> {
  return mutateRegistry((reg) => {
    const target = requireProject(reg, path);
    const set = new Set(target.reviewedPageIds ?? []);
    set.add(pageId);
    target.reviewedPageIds = [...set];
    return target;
  });
}

export async function getPlanningDecisions(path: string): Promise<PlanningDecision[]> {
  const reg = await loadRegistry();
  return findProject(reg, path)?.planningDecisions ?? [];
}

export async function savePlanningDecision(
  path: string,
  decision: PlanningDecision,
): Promise<Project> {
  return mutateRegistry((reg) => {
    const target = requireProject(reg, path);
    const decisions = (target.planningDecisions ?? []).filter((item) => item.key !== decision.key);
    target.planningDecisions = [...decisions, decision];
    return target;
  });
}

export async function removePlanningDecision(path: string, key: string): Promise<Project> {
  return mutateRegistry((reg) => {
    const target = requireProject(reg, path);
    target.planningDecisions = (target.planningDecisions ?? []).filter((item) => item.key !== key);
    return target;
  });
}

export async function clearPlanningDecisions(path: string): Promise<Project> {
  return mutateRegistry((reg) => {
    const target = requireProject(reg, path);
    delete target.planningDecisions;
    return target;
  });
}

/**
 * Advance a project's consolidation marker (ADR-0015) to the current page
 * count and stamp the time. Throws if the project isn't registered.
 */
export async function markConsolidated(
  path: string,
  pageCount: number,
): Promise<Project> {
  return mutateRegistry((reg) => {
    const target = requireProject(reg, path);
    target.lastConsolidatedPageCount = pageCount;
    target.lastConsolidatedAt = new Date().toISOString();
    return target;
  });
}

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
