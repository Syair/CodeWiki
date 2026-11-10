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

`bench/dependency-cases.yaml` holds the cases: public repositories pinned to a full commit sha. A private repository cannot be a committed case.

| case | repository | language | tracked files |
| --- | --- | --- | --- |
| `documenso` | documenso/documenso | TypeScript | 3,128 |
| `saleor` | saleor/saleor | Python | 4,730 |
| `paperless-ngx` | paperless-ngx/paperless-ngx | Python and TypeScript | 1,568 |

They were picked before anything was detected in them, by one rule: a maintained application rather than a library, between one and five thousand tracked files, expected to talk to outside services, and together covering the two language families the import extractor reads. Each is pinned to the head of its default branch on 2026-11-10. Three repositories are a small sample, and all three are well-known open-source products: none is an internal service of the kind most private repositories are.

Each case is checked out by hand under `bench/local/dependency-repos/<id>`, which is not committed. `pnpm bench:dependencies` names the two git commands when a checkout is missing or at another commit. It never clones.

### Gold

Gold asks one question of each repository: what does its own runtime code talk to that it does not own?

- **Annotators.** One Agent per repository read it and listed its external dependencies, each with the files that prove runtime use and how the code reaches it: an imported client package, a client package that is only declared, a generic HTTP client, or configuration alone. The annotators were not a person. They could read only their own checkout, and saw neither the detector nor the table of known packages.
- **Order.** The annotations were finished, adjudicated and committed before the detector first ran on any of the three repositories.
- **Adjudication.** The detector's author read the cited lines in each checkout, then applied one rule: keep every entry the annotator gave high or medium confidence, and drop every entry of low confidence. That dropped 10 of 56 entries and left 46. The author mapped names to ids and added no dependency the annotator had not listed.
- **One scorer change came out of the annotations, before any run.** A gold entry can now name the generic `vendor` of a product the table does not list (Azure AI Document Intelligence, Google Cloud KMS). Without it, a detected `azure` would have counted as wrong where the vendor-only rule below says it is neither.
- **In.** Third-party services, cloud products, databases, caches, search engines and queues, including optional integrations whose code ships in the repository.
- **Out.** Libraries and frameworks; development, test, CI and deployment tooling; generic protocols with no named vendor (SMTP, IMAP, OAuth, LDAP, webhooks); anything that appears only in tests, fixtures or documentation.
- **Ids.** The table's id where the table lists the dependency, and any stable id where it does not, so a dependency the table is missing counts as a miss. The product is named (`aws-s3`); the vendor alone (`aws`) only when no product can be named.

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
