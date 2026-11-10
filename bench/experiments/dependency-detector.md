# External-dependency detection from manifests and imports

**Status: not run.** The detector and the scorer exist. The cases, their gold and the pass criteria are not registered yet, so there is no result.

## The question

Can deterministic code tell a repository's external dependencies from its ordinary libraries well enough to list them on a page?

An **external dependency** is something the code talks to but does not own: a third-party service, a cloud product, a database or a queue. The detector reads two things and calls no Agent:

- the packages a manifest declares (`package.json`, `pyproject.toml`, `Cargo.toml`);
- the imports the import graph drops as external (`resolveSpecifier` returns null for them).

A package becomes a dependency only when a table of known packages names it (`src/lib/code/dependencies/known-dependencies.ts`). So the study measures three things:

1. **Precision and recall**, pooled and by kind (service, cloud, database, queue).
2. **How many packages fall outside the table.** This is the cost of keeping the table.
3. **What kind of dependency is missed.** An API called over bare HTTP, a resource named only in configuration or infrastructure code, or a language the import extractor does not read. This decides whether reading more file types is worth building.

## Method

### Cases

`bench/dependency-cases.yaml` holds the cases: public repositories pinned to a full commit sha. The plan is three repositories in at least two languages. A private repository cannot be a committed case.

Each case is checked out by hand under `bench/local/dependency-repos/<id>`, which is not committed. `pnpm bench:dependencies` names the two git commands when a checkout is missing or at another commit. It never clones.

### Gold

A person reads each repository and lists its external dependencies **before** looking at what the detector reports for it. The rules are in the header of the cases file:

- use the table's id where the table lists the dependency, and any stable id where it does not;
- name the product (`aws-s3`), and name the vendor alone (`aws`) only when no product can be named.

### Scoring

Detection is scored on identity ids. Evidence positions are not part of gold.

- **Right:** a detected id that gold lists.
- **Wrong:** a detected id that gold does not list.
- **Missed:** a gold id that was not detected.
- **Vendor only:** a detected generic vendor (`aws`) where gold lists only a product of it (`aws-s3`). It is counted as neither right nor wrong. A generic package such as `boto3` proves the vendor and cannot prove the product, and the product is already counted as missed.

Scores are pooled over cases by counting decisions.

### Pass criteria

**Not registered.** Write `criteria` in the cases file before the first scored run. The script refuses to score while it is null.

`pnpm bench:dependencies --repo PATH` detects in one checkout and prints what it found. It reads no gold and reports no score, so it can be run before the criteria exist. Do not run it on a case repository before that case's gold is written.

## If it fails

The dependency list is cut down to a package list: the packages and where each is used, with no claim that a service was recognized. Or it is not built.

## What this cannot say

- **The table decides the ceiling.** A service the table does not list cannot be detected, whatever the code does.
- **Imports are read in three languages.** TypeScript, JavaScript and Python. A Rust or Go repository is seen through its manifest only, and Go has no manifest reader yet.
- **Presence, not use.** A dependency found in code may not run in production, and one configured only at deploy time is not found at all.
- **The share outside the table counts a Python package twice** when it is both declared and imported. A distribution name (`google-cloud-storage`) and a module name (`google.cloud.storage`) are different namespaces, and nothing here joins them.
- **A reference has no line.** The import extractor returns specifiers without positions. Evidence for an import is the file; evidence for a manifest declaration is the file and line.
