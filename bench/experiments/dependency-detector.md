# External-dependency detection from manifests and imports

> **Removed (2026-11-14).** The detector and `pnpm bench:dependencies` were deleted after this and the dependency-naming trial both failed. This report stays as the record.

**Verdict: fail.** Over three repositories and 46 gold dependencies, precision is 0.90 and recall is 0.41. The registered criteria were precision at least 0.9 and recall at least 0.7.

- **What it reports is mostly right.** 19 of 21 reported dependencies are in gold.
- **It misses more than half.** 27 of 46 are not found. 11 are packages the table does not list, 8 are reached only over bare HTTP, 4 through a generic SDK or a wrapper library, 3 only through configuration, and 1 through a driver that two products share.
- **A complete table would not have passed either.** With all 11 table gaps closed, recall would be 30 of 46, which is 0.65.
- **The unidentified list is not reviewable.** Between 90% and 96% of the distinct packages in each repository fall outside the table: 138 to 215 packages, nearly all of them ordinary libraries.

The detector and the table are unchanged since the run. Nothing was tuned on these three repositories.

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

Precision at least 0.9 and recall at least 0.7, pooled over the cases. They were committed on 2026-11-10 (`e55258a`), before any case repository was cloned. The cases and their gold were committed next (`0bf3f72`), before the detector ran on them. The script refuses to score while `criteria` is null.

Precision is the stricter of the two because nothing in the plan lets a reader hide a wrong entry. Recall is looser because bare HTTP calls and configuration-only resources are out of reach by construction.

`pnpm bench:dependencies --repo PATH` detects in one checkout and prints what it found. It reads no gold and reports no score. Do not run it on a case repository before that case's gold is written.

## Results

One run, on 2026-11-10. Detection is deterministic, so a second run gives the same output. The full output is in [`dependency-detector/eval.txt`](dependency-detector/eval.txt).

| case | gold | right | wrong | missed | vendor only | time |
| --- | --- | --- | --- | --- | --- | --- |
| `documenso` | 21 | 8 | 1 | 13 | `gcp` | 1.4 s |
| `saleor` | 12 | 7 | 0 | 5 | `aws` | 2.6 s |
| `paperless-ngx` | 13 | 4 | 1 | 9 | `azure` | 0.9 s |
| **pooled** | **46** | **19** | **2** | **27** | | |

Pooled precision is 19 of 21, 0.90. Pooled recall is 19 of 46, 0.41.

| kind | right | wrong | missed |
| --- | --- | --- | --- |
| service | 6 | 1 | 16 |
| cloud | 5 | 0 | 7 |
| database | 7 | 1 | 1 |
| queue | 1 | 0 | 3 |

Databases are found: 7 of 8. Services are not: 6 of 22.

### Why 27 were missed

Each gold entry records how the code reaches the dependency, so every miss has one cause.

| cause | missed | which |
| --- | --- | --- |
| The package is there, and the table does not list it | 11 | `aws-cloudfront`, `gcp-kms`, `gcp-secret-manager`, `gcp-vertex-ai` (through `@ai-sdk/google-vertex`), `inngest`, `cloudflare-turnstile`, `plain`, `apache-tika`, `gotenberg` (paperless-ngx), `azure-ai-document-intelligence`, `ollama` |
| Called over bare HTTP | 8 | `mailchannels`, `google-sign-in`, `microsoft-entra-id`, `gotenberg` (documenso), `github` (twice), `avalara-avatax`, `saleor-usage-telemetry` |
| A generic SDK or a wrapper library hides the product | 4 | `aws-sqs` and `aws-s3` in saleor (`boto3`, django-storages), `gmail` and `microsoft-365` (`httpx_oauth.clients.*`) |
| Named only in configuration | 3 | `browserless`, `sendgrid`, `valkey` |
| Two products share one driver | 1 | `mariadb`, reported as `mysql` |

- **Gold reached by an import or a declaration: 35 of 46.** That is the ceiling for this detector, 0.76, and only if the table listed every package.
- **Bare HTTP and configuration together are 11 of 46.** No table change reaches them.
- **7 of the 8 bare-HTTP dependencies name their host in a string literal** in the checkout (`api.github.com`, `api.mailchannels.net`, `rest.avatax.com`, `usage-telemetry.saleor.io`, `accounts.google.com`, `login.microsoftonline.com`). The eighth, Gotenberg in documenso, takes its URL from the environment. This study did not test reading hosts, and it says nothing about how precise that would be.

### The two wrong answers

- **`datadog` in documenso.** `@datadog/pprof` is a root devDependency that no file imports. A rule that drops a dev-only declaration with no import would have removed it. The rule was not applied: it would have been chosen after seeing this result.
- **`mysql` in paperless-ngx.** `mysqlclient` is the driver, and the product the documentation supports is MariaDB. A package name cannot tell the two apart.

Precision sits exactly at the threshold. One more wrong answer in 21 would have failed it too.

### Outside the table

| case | packages in the table | outside it |
| --- | --- | --- |
| `documenso` | 13 | 200 (94%) |
| `saleor` | 15 | 138 (90%) |
| `paperless-ngx` | 9 | 215 (96%) |

The plan was to show packages outside the table as a list to confirm. At this size the list is the repository's whole dependency tree. The 11 packages that were real table gaps are about 2% of it.

## If it fails

It failed. The registered stop-loss is to cut the dependency list down to a package list, with no claim that a service was recognized, or not to build it.

What the result does not support:

- **Building the page as planned.** It would show under half of what a repository depends on, with nothing to say what is missing.
- **Fixing the table against these three repositories and scoring again.** The 11 gaps are known now, so a second score on the same cases would measure the fix, not the detector. A second round needs repositories that have not been looked at.

## What this cannot say

- **Three repositories.** All are well-known open-source products with many optional integrations. An internal service with a handful of dependencies may score differently in either direction.
- **The gold came from Agent annotators**, one per repository, adjudicated by the detector's author. It was not a person, and no second annotator checked for dependencies the first one overlooked.
- **Gold is broad.** It counts optional integrations, sign-in providers and servers the operator runs alongside the app. A narrower definition would raise recall.
- **The table decides the ceiling.** A service the table does not list cannot be detected, whatever the code does.
- **Imports are read in three languages.** TypeScript, JavaScript and Python. A Rust or Go repository is seen through its manifest only, and Go has no manifest reader yet.
- **Presence, not use.** A dependency found in code may not run in production, and one configured only at deploy time is not found at all.
- **The share outside the table counts a Python package twice** when it is both declared and imported. A distribution name (`google-cloud-storage`) and a module name (`google.cloud.storage`) are different namespaces, and nothing here joins them.
- **A reference has no line.** The import extractor returns specifiers without positions. Evidence for an import is the file; evidence for a manifest declaration is the file and line.
