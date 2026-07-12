/**
 * Cross-project registry stored at `~/.codewiki/config.json`. Lets one
 * running CodeWiki process serve multiple target codebases via the top-bar
 * project switcher (ADR-0009).
 *
 * The registry is small JSON; we read it on every server-side access rather
 * than caching, so a switch performed by one tab is visible to the next
 * request from any tab. Writes are atomic (tmp + rename).
 */

import {
  readFile,
  writeFile,
  mkdir,
  rename,
  stat,
  readdir,
  access,
  cp,
  rm,
} from "node:fs/promises";
import { join, basename, isAbsolute, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { expandLockDir, WIKI_DIR } from "@/lib/wiki/layout";

export type Project = {
  /** Absolute path to the target codebase root. */
  path: string;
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
   * Stable server identity of the opt-in Cloud project bound to this local
   * WikiTarget (ADR-0032). Machine-local like `path`/`outputPath`; the Cloud
   * never receives either absolute path. Optional keeps signed-out/offline and
   * pre-Cloud registries fully compatible.
   */
  cloudProjectId?: string;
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
   * Accumulation marker for consolidation (ADR-0015): the total page count at
   * the last consolidation. "Pages added since" = current count − this, which
   * drives the on-open "time to consolidate" prompt. Optional; older
   * registries load unchanged.
   */
  lastConsolidatedPageCount?: number;
  /** ISO-8601 timestamp of the last consolidation. */
  lastConsolidatedAt?: string;
};

export type Registry = {
  projects: Project[];
  /** Absolute path of the currently-targeted project. */
  currentPath: string | null;
};

// Test/deployment isolation hook: production defaults to the user's home,
// while a smoke server can use an empty temporary registry without touching
// the user's real project bindings.
const CONFIG_DIR = process.env.CODEWIKI_CONFIG_DIR ?? join(homedir(), ".codewiki");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");

const EMPTY: Registry = { projects: [], currentPath: null };

async function pathIsDirectory(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isDirectory();
  } catch {
    return false;
  }
}

async function readRaw(): Promise<Registry> {
  try {
    const text = await readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(text) as Partial<Registry>;
    return {
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      currentPath:
        typeof parsed.currentPath === "string" ? parsed.currentPath : null,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY };
    throw err;
  }
}

async function writeRaw(registry: Registry): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  const tmp = CONFIG_PATH + ".tmp";
  await writeFile(tmp, JSON.stringify(registry, null, 2), "utf8");
  await rename(tmp, CONFIG_PATH);
}

/**
 * Load the registry, auto-bootstrapping it on first ever access from the
 * CODEWIKI_TARGET env var or `process.cwd()`. This means a fresh `pnpm dev`
 * (no registry file yet) lands the user on the CodeWiki repo with no setup.
 */
export async function loadRegistry(): Promise<Registry> {
  const reg = await readRaw();
  if (reg.projects.length > 0 && reg.currentPath) return reg;

  const fallback = process.env.CODEWIKI_TARGET ?? process.cwd();
  if (!(await pathIsDirectory(fallback))) return reg;

  const bootstrap: Project = {
    path: fallback,
    name: basename(fallback) || "Project",
    addedAt: new Date().toISOString(),
  };
  const next: Registry = {
    projects:
      reg.projects.find((p) => p.path === fallback) === undefined
        ? [...reg.projects, bootstrap]
        : reg.projects,
    currentPath: reg.currentPath ?? bootstrap.path,
  };
  await writeRaw(next);
  return next;
}

export async function getCurrentProject(): Promise<Project | null> {
  const reg = await loadRegistry();
  if (!reg.currentPath) return null;
  return reg.projects.find((p) => p.path === reg.currentPath) ?? null;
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
  const reg = await loadRegistry();
  const outputPath = normalizeOutputPath(input.outputPath);
  if (outputPath !== undefined) {
    assertOutputPath(reg, input.path, outputPath);
  }
  const existing = reg.projects.find((p) => p.path === input.path);
  if (existing) {
    if (input.name && input.name !== existing.name) existing.name = input.name;
    if (outputPath !== undefined) existing.outputPath = outputPath;
    await writeRaw(reg);
    return existing;
  }
  const next: Project = {
    path: input.path,
    name: input.name?.trim() || basename(input.path) || "Project",
    addedAt: new Date().toISOString(),
    ...(outputPath !== undefined ? { outputPath } : {}),
  };
  reg.projects.push(next);
  if (!reg.currentPath) reg.currentPath = next.path;
  await writeRaw(reg);
  return next;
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
  return reg.projects.find((p) => p.path === path) ?? null;
}

/**
 * Normalize a user-supplied output path: trim, treat blank as "unset"
 * (`undefined`), and reject a relative path (it would resolve against the
 * server's cwd unpredictably — ADR-0023).
 */
function normalizeOutputPath(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!isAbsolute(trimmed)) {
    throw new Error(`Output path must be absolute: ${trimmed}`);
  }
  return trimmed;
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
 * Hard-refuse an output path that would collide with another project's
 * effective wiki dir (ADR-0023): two projects writing the same directory
 * interleave `index.json`/`.mdx` and silently corrupt both.
 */
function assertOutputPath(reg: Registry, path: string, outputPath: string): void {
  for (const p of reg.projects) {
    if (p.path === path) continue;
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

/** Whether a generation lock is currently held under `dir` (see expand-lock). */
async function isGenerationLocked(dir: string): Promise<boolean> {
  try {
    await access(expandLockDir(dir));
    return true;
  } catch {
    return false;
  }
}

/** Move a directory, falling back to copy+remove across filesystems (EXDEV). */
async function moveDir(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  try {
    await rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      await cp(src, dest, { recursive: true });
      await rm(src, { recursive: true, force: true });
      return;
    }
    throw err;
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
  const reg = await loadRegistry();
  const target = reg.projects.find((p) => p.path === path);
  if (!target) throw new Error(`Project not registered: ${path}`);
  const normalized = normalizeOutputPath(outputPath);
  if (normalized !== undefined) assertOutputPath(reg, path, normalized);
  if (normalized !== undefined) target.outputPath = normalized;
  else delete target.outputPath;
  await writeRaw(reg);
  return target;
}

/**
 * Migrate the wiki (ADR-0023): move the project's current wiki directory to a
 * new location, then repoint `outputPath`. Self-contained — the source is the
 * project's *current* effective wiki dir, so it never depends on a prior
 * `setOutputPath`. A blank `outputPath` migrates back to the in-repo default.
 *
 * Guards: the destination must not be the same as the source, must be empty if
 * it exists, must not collide with another project, and the source must have
 * content and not be mid-generation.
 */
export async function migrateOutput(
  path: string,
  outputPath: string | null,
): Promise<Project> {
  const reg = await loadRegistry();
  const target = reg.projects.find((p) => p.path === path);
  if (!target) throw new Error(`Project not registered: ${path}`);

  const normalized = normalizeOutputPath(outputPath);
  const dest = normalized ?? join(target.path, WIKI_DIR);
  assertOutputPath(reg, path, dest);

  const src = effectiveWikiDir(target);
  if (!samePath(src, dest)) {
    if (!(await dirHasContent(src))) {
      throw new Error(`Nothing to migrate: ${src} is empty.`);
    }
    if (await isGenerationLocked(src)) {
      throw new Error("A wiki generation is in progress; try again when it finishes.");
    }
    if (await dirHasContent(dest)) {
      throw new Error(`Destination is not empty: ${dest}.`);
    }
    await moveDir(src, dest);
  }

  if (normalized !== undefined) target.outputPath = normalized;
  else delete target.outputPath;
  await writeRaw(reg);
  return target;
}

export async function setCurrentProject(path: string): Promise<Project> {
  const reg = await loadRegistry();
  const target = reg.projects.find((p) => p.path === path);
  if (!target) {
    throw new Error(`Project not registered: ${path}`);
  }
  reg.currentPath = path;
  await writeRaw(reg);
  return target;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Bind (or unbind) one stable Cloud project without changing either local path. */
export async function setCloudProjectBinding(
  path: string,
  cloudProjectId: string | null,
): Promise<Project> {
  const reg = await loadRegistry();
  const target = reg.projects.find((project) => project.path === path);
  if (!target) throw new Error(`Project not registered: ${path}`);
  if (cloudProjectId !== null && !UUID.test(cloudProjectId)) {
    throw new Error("Invalid Cloud project id");
  }
  if (cloudProjectId === null) delete target.cloudProjectId;
  else target.cloudProjectId = cloudProjectId;
  await writeRaw(reg);
  return target;
}

/**
 * Reconnect one stable Cloud project id to machine-local source/wiki paths.
 * Paths are written only to this registry; callers must never send them to
 * Cloud. Existing bindings are moved in place so a directory move does not
 * create a duplicate Cloud identity.
 */
export async function reconnectCloudProject(input: {
  cloudProjectId: string;
  sourceRoot: string;
  wikiDir: string;
}): Promise<Project> {
  if (!UUID.test(input.cloudProjectId)) throw new Error("Invalid Cloud project id");
  if (!isAbsolute(input.sourceRoot) || !(await pathIsDirectory(input.sourceRoot))) {
    throw new Error(`Source root is not an absolute directory: ${input.sourceRoot}`);
  }
  if (!isAbsolute(input.wikiDir) || !(await pathIsDirectory(input.wikiDir))) {
    throw new Error(`Wiki dir is not an absolute directory: ${input.wikiDir}`);
  }

  const reg = await loadRegistry();
  const bound = reg.projects.find((project) => project.cloudProjectId === input.cloudProjectId);
  const atSource = reg.projects.find((project) => samePath(project.path, input.sourceRoot));
  if (bound && atSource && atSource !== bound) {
    throw new Error("Source root is already registered as another local project");
  }
  if (atSource && atSource !== bound && atSource.cloudProjectId && atSource.cloudProjectId !== input.cloudProjectId) {
    throw new Error("Source root is already bound to a different Cloud project");
  }
  const target = bound ?? atSource;
  if (target) {
    assertOutputPath(reg, target.path, input.wikiDir);
    const oldPath = target.path;
    target.path = resolve(input.sourceRoot);
    target.name = basename(target.path) || target.name;
    target.cloudProjectId = input.cloudProjectId;
    if (samePath(input.wikiDir, join(target.path, WIKI_DIR))) delete target.outputPath;
    else target.outputPath = resolve(input.wikiDir);
    if (reg.currentPath && samePath(reg.currentPath, oldPath)) reg.currentPath = target.path;
    await writeRaw(reg);
    return target;
  }

  const next: Project = {
    path: resolve(input.sourceRoot),
    name: basename(input.sourceRoot) || "Project",
    addedAt: new Date().toISOString(),
    cloudProjectId: input.cloudProjectId,
    ...(samePath(input.wikiDir, join(input.sourceRoot, WIKI_DIR))
      ? {}
      : { outputPath: resolve(input.wikiDir) }),
  };
  assertOutputPath(reg, next.path, effectiveWikiDir(next));
  reg.projects.push(next);
  reg.currentPath = next.path;
  await writeRaw(reg);
  return next;
}

/**
 * Advance a project's catch-up baseline (ADR-0012) to `sha` and stamp the
 * review time. Also clears the per-user review-queue dismissals (ADR-0021):
 * advancing the baseline hides everything generated before it, so the
 * reviewed-set is now redundant and must not grow unbounded. No-op-throws if
 * the project isn't registered.
 */
export async function markReviewed(
  path: string,
  sha: string,
): Promise<Project> {
  const reg = await loadRegistry();
  const target = reg.projects.find((p) => p.path === path);
  if (!target) {
    throw new Error(`Project not registered: ${path}`);
  }
  target.lastReviewedSha = sha;
  target.lastReviewedAt = new Date().toISOString();
  delete target.reviewedPageIds; // coupling: bulk-accept clears the granular set
  await writeRaw(reg);
  return target;
}

/**
 * Read the per-user review-queue dismissals for a project (ADR-0021). Empty
 * array when the project isn't registered or has dismissed nothing.
 */
export async function getReviewedPageIds(path: string): Promise<string[]> {
  const reg = await loadRegistry();
  const target = reg.projects.find((p) => p.path === path);
  return target?.reviewedPageIds ?? [];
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
  const reg = await loadRegistry();
  const target = reg.projects.find((p) => p.path === path);
  if (!target) {
    throw new Error(`Project not registered: ${path}`);
  }
  const set = new Set(target.reviewedPageIds ?? []);
  set.add(pageId);
  target.reviewedPageIds = [...set];
  await writeRaw(reg);
  return target;
}

/**
 * Advance a project's consolidation marker (ADR-0015) to the current page
 * count and stamp the time. Throws if the project isn't registered.
 */
export async function markConsolidated(
  path: string,
  pageCount: number,
): Promise<Project> {
  const reg = await loadRegistry();
  const target = reg.projects.find((p) => p.path === path);
  if (!target) {
    throw new Error(`Project not registered: ${path}`);
  }
  target.lastConsolidatedPageCount = pageCount;
  target.lastConsolidatedAt = new Date().toISOString();
  await writeRaw(reg);
  return target;
}

export async function removeProject(path: string): Promise<void> {
  const reg = await loadRegistry();
  const remaining = reg.projects.filter((p) => p.path !== path);
  if (remaining.length === reg.projects.length) return; // not present, no-op
  reg.projects = remaining;
  if (reg.currentPath === path) {
    reg.currentPath = remaining[0]?.path ?? null;
  }
  await writeRaw(reg);
}
