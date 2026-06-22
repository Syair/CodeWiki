/**
 * Cross-project registry stored at `~/.codewiki/config.json`. Lets one
 * running CodeWiki process serve multiple target codebases via the top-bar
 * project switcher (ADR-0009).
 *
 * The registry is small JSON; we read it on every server-side access rather
 * than caching, so a switch performed by one tab is visible to the next
 * request from any tab. Writes are atomic (tmp + rename).
 */

import { readFile, writeFile, mkdir, rename, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir } from "node:os";

export type Project = {
  /** Absolute path to the target codebase root. */
  path: string;
  /** Display name. Defaults to the directory basename. */
  name: string;
  /** ISO-8601 timestamp when this project was added. */
  addedAt: string;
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

const CONFIG_DIR = join(homedir(), ".codewiki");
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
}): Promise<Project> {
  if (!input.path) throw new Error("path required");
  if (!(await pathIsDirectory(input.path))) {
    throw new Error(`path is not a directory: ${input.path}`);
  }
  const reg = await loadRegistry();
  const existing = reg.projects.find((p) => p.path === input.path);
  if (existing) {
    if (input.name && input.name !== existing.name) {
      existing.name = input.name;
      await writeRaw(reg);
    }
    return existing;
  }
  const next: Project = {
    path: input.path,
    name: input.name?.trim() || basename(input.path) || "Project",
    addedAt: new Date().toISOString(),
  };
  reg.projects.push(next);
  if (!reg.currentPath) reg.currentPath = next.path;
  await writeRaw(reg);
  return next;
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
