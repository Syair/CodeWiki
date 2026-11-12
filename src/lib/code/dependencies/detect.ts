/**
 * Detect a repository's external dependencies from its manifests and its
 * imports, with no Agent call.
 *
 * Two sources of evidence, both already in the file universe:
 *
 * - a **manifest** declares a package (`package.json`, `pyproject.toml`,
 *   `Cargo.toml`), cited by line;
 * - a **reference** is an import of a package the resolver could not place in
 *   the repository — the specifiers the import graph drops as external
 *   (`resolveSpecifier` returns null for them).
 *
 * A package becomes a dependency only through the table of known packages
 * (`identifyPackage`). Everything else is returned as unidentified, kept apart
 * so a consumer never mistakes a package for a recognized service.
 *
 * The result is a pure function of the files' bytes, so it is computed on
 * read and never stored: there is nothing here for drift to guard.
 *
 * What it cannot see, by construction: an API called over bare HTTP, a
 * resource named only in configuration or infrastructure code, and imports in
 * a language the import extractor does not read (it reads TypeScript,
 * JavaScript and Python).
 */

import { builtinModules } from "node:module";
import { mapBounded } from "@/lib/util/async";
import { langForPath } from "@/lib/code/treesitter";
import {
  extractSpecifiers,
  IMPORT_GRAPH_LANGS,
  isExcluded,
  isGraphNodePath,
  MAX_IMPORT_SOURCE_BYTES,
  resolveSpecifier,
  type ModuleResolutionOptions,
} from "@/lib/code/graph/imports";
import {
  identifyPackage,
  normalizePackageName,
  type DependencyIdentity,
  type Ecosystem,
} from "./known-dependencies";
import { extractHosts } from "./hosts";
import { manifestKind, parseManifest } from "./manifests";
import { PYTHON_STDLIB } from "./python-stdlib";

export type DependencyEvidence = {
  /** Repo-relative POSIX path. */
  path: string;
  /** 1-based line of a manifest declaration. A reference has none: the import extractor reports no position. */
  line?: number;
  source: "manifest" | "reference";
  ecosystem: Ecosystem;
  /** The package or module as the file names it. */
  package: string;
  /** A manifest declaration for development, tests or the build only. */
  dev?: true;
};

export type DetectedDependency = {
  identity: DependencyIdentity;
  evidence: DependencyEvidence[];
};

/** A package the table does not list. It may be a library, or a service the table is missing. */
export type UnidentifiedPackage = {
  ecosystem: Ecosystem;
  name: string;
  evidence: DependencyEvidence[];
};

/** A host a source file names in a URL literal. A candidate name: nothing here says it is a dependency. */
export type HostCandidate = {
  host: string;
  evidence: { path: string; line: number }[];
};

export type DependencyDetection = {
  dependencies: DetectedDependency[];
  unidentified: UnidentifiedPackage[];
  /** Present only when hosts were asked for. */
  hosts?: HostCandidate[];
  scanned: { manifests: number; sources: number };
};

const DEFAULT_CONCURRENCY = 8;

const NODE_BUILTINS: ReadonlySet<string> = new Set(builtinModules);

/**
 * A registry package name. Lower-case only, as the registry requires, which is
 * also what keeps unresolved path aliases out: `@/lib/x`, `~/x`, `$lib/x` and
 * `#internal` are not names.
 */
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** The package a bare JavaScript specifier imports from, or null when it names no registry package. */
function npmPackageOf(specifier: string): string | null {
  // `node:fs`, `data:…`, `virtual:…`, `https://…`
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null;
  const segments = specifier.split("/");
  const name = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
  if (!NPM_NAME.test(name)) return null;
  if (NODE_BUILTINS.has(name) || NODE_BUILTINS.has(specifier)) return null;
  return name;
}

/**
 * Every name a Python file in the repository could be imported by: its own
 * module name and each directory above it. An absolute import the resolver
 * refuses for being ambiguous still starts with one of these, and reporting it
 * as an unidentified package would be noise the repository itself explains.
 */
function ownPythonModules(files: readonly string[]): Set<string> {
  const own = new Set<string>();
  for (const file of files) {
    if (!file.endsWith(".py")) continue;
    const segments = file.slice(0, -3).split("/");
    for (const segment of segments) own.add(segment);
  }
  return own;
}

/** A project name as a host label would spell it: `Paperless-ngx` and `paperless_ngx` are `paperlessngx`. */
function ownLabel(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

type Finding = { identity: DependencyIdentity | null; evidence: DependencyEvidence };

/**
 * One file's findings. A generic vendor is dropped where the same file proves
 * one of its products: `from google.cloud import storage` names both
 * `google.cloud` and `google.cloud.storage`, and a manifest that declares
 * `@aws-sdk/client-s3` next to `@aws-sdk/credential-providers` is evidence of
 * AWS S3, not of a second, unnamed AWS product.
 */
function fileFindings(evidence: readonly DependencyEvidence[]): Finding[] {
  const found = evidence.map((e) => ({
    identity: identifyPackage(e.ecosystem, e.package),
    evidence: e,
  }));
  const covered = new Set(found.flatMap((f) => (f.identity?.vendor ? [f.identity.vendor] : [])));
  return found.filter((f) => !(f.identity && covered.has(f.identity.id)));
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function evidenceOrder(a: DependencyEvidence, b: DependencyEvidence): number {
  return (
    byText(a.path, b.path) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    byText(a.source, b.source) ||
    byText(a.package, b.package)
  );
}

function evidenceKey(e: DependencyEvidence): string {
  return [e.path, e.line ?? "", e.source, e.ecosystem, e.package].join("\0");
}

export async function detectDependencies(input: {
  /** Tracked files, repo-relative POSIX. */
  files: readonly string[];
  /** Read one file by its repo-relative path; a failure skips the file. */
  read: (path: string) => Promise<string>;
  /** The repository's own module resolution, so a path alias is not mistaken for a package. */
  resolution?: ModuleResolutionOptions;
  concurrency?: number;
  /**
   * Also collect the hosts that URL literals name. `own` lists the names the
   * project goes by: a host under one of them (`app.<name>.com`) is the
   * project's own and is left out.
   */
  hosts?: { own: readonly string[] };
}): Promise<DependencyDetection> {
  const { files, read } = input;
  const concurrency = input.concurrency ?? DEFAULT_CONCURRENCY;
  const findings: Finding[] = [];

  /* Manifests. Excluded trees (vendored code, test fixtures) declare someone else's dependencies. */
  const manifestPaths = files.filter((path) => manifestKind(path) !== null && !isExcluded(path));
  const manifests = await mapBounded(manifestPaths, concurrency, async (path) => {
    const kind = manifestKind(path);
    if (!kind) return null;
    try {
      return { path, manifest: parseManifest(kind, await read(path)) };
    } catch {
      return null;
    }
  });
  /** Packages the repository publishes itself: a workspace sibling is not external. */
  const ownPackages = new Set<string>();
  for (const entry of manifests) {
    if (entry?.manifest.self) ownPackages.add(entry.manifest.self);
  }
  for (const entry of manifests) {
    if (!entry) continue;
    findings.push(
      ...fileFindings(
        entry.manifest.declared
          .filter((declared) => !ownPackages.has(declared.name))
          .map(
            (declared): DependencyEvidence => ({
              path: entry.path,
              line: declared.line,
              source: "manifest",
              ecosystem: declared.ecosystem,
              package: declared.name,
              ...(declared.dev ? { dev: true as const } : {}),
            }),
          ),
      ),
    );
  }

  /* References. The same node set the import graph resolves against, so "external" means one thing. */
  const nodes = files.filter(isGraphNodePath);
  const fileSet = new Set(nodes);
  const sources = nodes.filter((path) => {
    const lang = langForPath(path);
    return lang !== null && IMPORT_GRAPH_LANGS.has(lang);
  });
  const ownPython = ownPythonModules(files);

  const referenced = await mapBounded(sources, concurrency, async (path) => {
    const lang = langForPath(path);
    if (!lang) return [];
    let source: string;
    try {
      source = await read(path);
    } catch {
      return [];
    }
    if (Buffer.byteLength(source, "utf8") > MAX_IMPORT_SOURCE_BYTES) return [];
    const python = lang === "python";
    const packages = new Set<string>();
    for (const specifier of await extractSpecifiers(source, lang)) {
      if (specifier.startsWith(".")) continue;
      const resolved = resolveSpecifier(path, specifier, fileSet, {
        ...input.resolution,
        kind: python ? "py" : "js",
      });
      if (resolved !== null) continue;
      if (python) {
        const top = specifier.split(".")[0];
        // A known module is kept whole: the table matches on its dotted prefix.
        if (identifyPackage("python", specifier)) packages.add(specifier);
        else if (!PYTHON_STDLIB.has(top) && !ownPython.has(top)) packages.add(top);
      } else {
        const name = npmPackageOf(specifier);
        if (name && !ownPackages.has(name)) packages.add(name);
      }
    }
    const ecosystem: Ecosystem = python ? "python" : "npm";
    return {
      evidence: [...packages].map(
        (name): DependencyEvidence => ({ path, source: "reference", ecosystem, package: name }),
      ),
      hosts: input.hosts ? await extractHosts(source, lang) : [],
    };
  });
  const hosts = new Map<string, HostCandidate>();
  const own = new Set((input.hosts?.own ?? []).map(ownLabel).filter(Boolean));
  for (const [index, perFile] of referenced.entries()) {
    if (Array.isArray(perFile)) continue;
    findings.push(...fileFindings(perFile.evidence));
    for (const { host, line } of perFile.hosts) {
      if (host.split(".").some((label) => own.has(ownLabel(label)))) continue;
      const entry = hosts.get(host) ?? { host, evidence: [] };
      entry.evidence.push({ path: sources[index], line });
      hosts.set(host, entry);
    }
  }

  /* Fold. Sorted throughout: the output must not depend on read order. */
  const dependencies = new Map<string, DetectedDependency>();
  const unidentified = new Map<string, UnidentifiedPackage>();
  const seen = new Set<string>();
  for (const { identity, evidence } of findings) {
    if (identity) {
      // A Python `from M import name` yields both `M` and `M.name`; one file is one piece of evidence.
      const key = `${identity.id}\0${evidence.path}\0${evidence.source}\0${evidence.line ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = dependencies.get(identity.id) ?? { identity, evidence: [] };
      entry.evidence.push(evidence);
      dependencies.set(identity.id, entry);
    } else {
      const name = normalizePackageName(evidence.ecosystem, evidence.package);
      const key = `${evidence.ecosystem}\0${name}`;
      if (seen.has(`${key}\0${evidenceKey(evidence)}`)) continue;
      seen.add(`${key}\0${evidenceKey(evidence)}`);
      const entry = unidentified.get(key) ?? { ecosystem: evidence.ecosystem, name, evidence: [] };
      entry.evidence.push(evidence);
      unidentified.set(key, entry);
    }
  }
  for (const entry of dependencies.values()) entry.evidence.sort(evidenceOrder);
  for (const entry of unidentified.values()) entry.evidence.sort(evidenceOrder);

  return {
    dependencies: [...dependencies.values()].sort((a, b) => byText(a.identity.id, b.identity.id)),
    unidentified: [...unidentified.values()].sort(
      (a, b) => byText(a.ecosystem, b.ecosystem) || byText(a.name, b.name),
    ),
    ...(input.hosts
      ? { hosts: [...hosts.values()].sort((a, b) => byText(a.host, b.host)) }
      : {}),
    scanned: { manifests: manifests.filter(Boolean).length, sources: sources.length },
  };
}
