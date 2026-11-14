# Naming packages and hosts with an Agent

> **Removed (2026-11-14).** The detector, the naming Agent and their bench were deleted after this trial failed. This report stays as the record.

**Verdict: fail.** On three repositories nobody had looked at, with 61 gold dependencies, the arm under test scored precision 0.83 to 0.87 and recall 0.54 to 0.59 over three runs. The registered criteria were precision at least 0.9 and recall at least 0.7, in every run. No run met either.

- **It finds three times what the table finds.** Recall rises from 0.16 (table) to 0.33 (Agent names packages) to 0.54–0.59 (Agent also names hosts).
- **Hosts cost precision.** Naming packages keeps precision at 0.91–0.95. Adding hosts takes it to 0.83–0.87: a host in a help text or a link is named as if the code called it.
- **Fifteen of 61 are out of reach of names.** Twelve have no URL literal in the source, because the user or the operator supplies the URL. Three are named only in configuration or in a file type the detector does not read.
- **Spelling was not the cause.** No wrong id was another spelling of a missed gold entry. A lenient score would equal the strict one.

Protocol: [`preregistration.md`](preregistration.md). The detector was frozen at `306aec27` before any annotation was read. Gold was committed at `3930520e` before any run. Nothing changed between the freeze and the runs, and no run was repeated.

## Results

One run of the table arm and three of each Agent arm, on 2026-11-12. Full output: [`trial/`](trial/).

| arm | run | right | wrong | missed | precision | recall |
| --- | --- | --- | --- | --- | --- | --- |
| 1. table | 1 | 10 | 1 | 51 | 0.91 | 0.16 |
| 2. packages | 1 | 21 | 1 | 40 | 0.95 | 0.34 |
| | 2 | 20 | 1 | 41 | 0.95 | 0.33 |
| | 3 | 20 | 2 | 41 | 0.91 | 0.33 |
| **3. packages and hosts** | 1 | 33 | 5 | 28 | 0.87 | 0.54 |
| | 2 | 36 | 7 | 25 | 0.84 | 0.59 |
| | 3 | 34 | 7 | 27 | 0.83 | 0.56 |

Arm 3 by case, as right / wrong / missed in runs 1, 2 and 3:

| case | gold | run 1 | run 2 | run 3 |
| --- | --- | --- | --- | --- |
| `papermark` | 29 | 17 / 2 / 12 | 19 / 4 / 10 | 19 / 3 / 10 |
| `healthchecks` | 27 | 12 / 0 / 15 | 13 / 0 / 14 | 11 / 0 / 16 |
| `mealie` | 5 | 4 / 3 / 1 | 4 / 3 / 1 | 4 / 4 / 1 |

Naming Agent: DeepSeek, `deepseek-v4-flash`, effort high, prompt version 1, 40 names a request. It was asked about 333 names in arm 3 (187, 36 and 110) and took 6 to 63 seconds a repository.

### Why 25 were missed in every run

| cause | missed | which |
| --- | --- | --- |
| No URL literal in the source: the user or the operator supplies the URL | 12 | In healthchecks: `signal`, `matrix`, `zulip`, `gotify`, `google-chat`, `mattermost`, `microsoft-teams`, `pagertree`, `rocket-chat`, `spike-sh`, `splunk-on-call`. In mealie: `flaresolverr`. |
| The table names only the vendor, and the package never reached the Agent | 4 | `upstash-redis`, `upstash-qstash`, `vercel-blob`, `vercel-edge-config` |
| Named only in configuration, or in a file the detector does not read | 3 | `postgresql` in papermark (a Prisma schema), `postgresql` and `mysql` in healthchecks (`requirements.txt` and Django settings) |
| The host was a candidate and the Agent did not name it | 2 | `slack` in papermark (`slack.com`), `vercel-api` (`api.vercel.com`) |
| Not traced to one cause | 4 | `aws-cloudfront`, `linkedin`, `google-tag-manager`, `statsd` |

The first cause was assigned from the list of host candidates, which holds no host for these twelve. The cited lines were not read one by one.

Three more were missed in some runs only: `tinybird` and `microsoft-office-online` in run 1, `slack` and `discord` in healthchecks in two runs and one.

**The vendor rule had a hole.** A package the table names only by vendor is sent on to the Agent for the product, but only for vendors the table also lists products of. `upstash` and `vercel` have no product entries, so their packages stopped at the table. This was in the frozen detector and was not fixed. With all four found, recall in the best run would have been 40 of 61, 0.66, still under the bar.

### The wrong answers

| id | runs | from | why gold does not have it |
| --- | --- | --- | --- |
| `microsoft-entra-id` | 3 | host `login.microsoftonline.com` | Both annotators left Microsoft Entra out by name. |
| `ssocircle` | 3 | host `idp.ssocircle.com` | Not listed by either annotator. |
| `cloudflare-turnstile` | 3 | host `challenges.cloudflare.com` in mealie | One annotator left Cloudflare out by name; the other did not list it. |
| `crowdin` | 3 | host `api.crowdin.com` | Both annotators left Crowdin out by name. |
| `mqtt` | 3 | the table (`paho-mqtt`) | Both annotators left the MQTT broker out by name. It is the table arm's one wrong answer too. |
| `tus` | 2 | a package | Not listed by either annotator; one left the tus upload protocol out by name. |
| `gravatar` | 1 | host `gravatar.com` | Both annotators gave it low confidence, so adjudication dropped it. |
| `vimeo` | 1 | host `player.vimeo.com` | Both annotators left video sites out. |

Six of the eight come from hosts. A host says that a URL is written in the code. It does not say that the code calls it.

## The development set

The first study's three repositories, where the detector and the prompts were tuned. Two runs of arm 3 there, before the freeze: precision 0.88 and 0.85, recall 0.78 and 0.76 ([`dev/`](dev/)). The prompts hold examples taken from those repositories, so these numbers flatter the detector, and the gold there has no aliases. On unseen repositories recall fell by about 0.2.

## What follows

The registered consequence stands. The dependency list is not built, in this form or the first, and steps 1 to 3 of the evolution plan close: the dependency list, the extra file types that fed it, and the purpose notes. The credential deny list (2a) is unaffected.

What the two studies leave behind:

- **Naming packages is precise but shallow.** At 0.91–0.95 precision and 0.33 recall it could label the packages it recognizes. It cannot claim to list what a repository depends on.
- **A second attempt would need a different source of evidence**, not a better prompt. Fifteen of 61 dependencies leave no name in source code at all, and the hosts that do appear are as often links as calls.

## What this cannot say

- **Three repositories**, all open-source products. healthchecks is unusual: most of its 27 dependencies are notification services reached at a URL the user supplies. It weighs heavily in the pooled recall. Without it, the best run's recall would be 23 of 34, 0.68, and precision 0.77.
- **Gold came from Agents**, two per repository. They agreed on every one of the 61 entries, which is agreement between two models from one maker, not proof. No person checked it.
- **The author adjudicated gold after building the detector.** The freeze kept the detector from following gold. It did not keep the author's reading of the rules from following the detector. Two readings went against the detector: `upstash` and `vercel` were treated as vendors, and vendor-alone aliases were dropped.
- **One naming model.** A stronger model may name hosts more carefully. It would still have nothing to name for the fifteen.
- **The fixed detector was not re-run.** The hole in the vendor rule is known and its effect is estimated above, not measured.
