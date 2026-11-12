# Pre-registration: naming packages and hosts with an Agent

Registered on 2026-11-12, before any annotation of the new repositories was read and before any detector ran on them.

The first study ([`../dependency-detector.md`](../dependency-detector.md)) failed: precision 0.90, recall 0.41, against 0.9 and 0.7. A table of known packages cannot name most of what a repository talks to, and 8 of 46 gold dependencies were reached over bare HTTP. This study tests one redesign on repositories nobody has looked at.

## The question

Deterministic code finds candidate names. An Agent that sees only a name, and never the repository, says what the name is. Does that list a repository's external dependencies well enough to show on a page?

## What is tested

- **Candidates are found by code.** Packages from manifests and imports, as before. New: hosts from URL string literals in source files.
- **The table answers first.** A name the table lists never reaches the Agent.
- **The Agent names the rest.** For each remaining package or host it returns a dependency identity or says it is not one. It gets names only: no file content, no repository tools.
- **The Agent is an API Agent** (DeepSeek), because only an API Agent can be denied repository access. A CLI Agent's access policy is an instruction, not a barrier.

## Arms

| arm | what runs |
| --- | --- |
| 1. table | The first study's detector, unchanged. Deterministic; one run. |
| 2. packages | Table, then the Agent names the packages outside it. |
| 3. packages and hosts | Arm 2, then the Agent names the hosts. **This is the arm the verdict is about.** |

Arms 2 and 3 run three times each, with no cache between runs, because an Agent's answers vary.

## Cases

The three repositories of the first study are now a development set. The detector, the prompts and the model settings may be tuned on them freely. Their scores are reported for reference and are not a verdict.

Three new repositories, picked by the first study's rule: a maintained application rather than a library, between one and five thousand tracked files, expected to talk to outside services, and together covering the two language families the import extractor reads.

Candidates were written down in a fixed order per slot before any was inspected, and the first in range was taken. Only the tracked-file count and the last push date were read (GitHub API). Nothing was detected in any of them.

| slot | candidates in order (tracked files) | taken |
| --- | --- | --- |
| TypeScript | formbricks/formbricks (7,929, out), mfts/papermark (1,767) | `papermark` |
| Python | healthchecks/healthchecks (1,275) | `healthchecks` |
| Python and TypeScript | makeplane/plane (5,188, out), HumanSignal/label-studio (5,960, out), open-webui/open-webui (5,313, out) | none in range |

No listed mixed candidate was in range. The third case is mealie-recipes/mealie (1,781 files, a Python server with a TypeScript front end), the only other candidate looked up that has both languages. dubinc/dub (2,377) and langfuse/langfuse (7,941) were looked up and not used.

| case | repository | commit |
| --- | --- | --- |
| `papermark` | mfts/papermark | `ed19717ec02a1ac79aecf5569159aa9d2d869312` |
| `healthchecks` | healthchecks/healthchecks | `255075ce65ee0997fd9d3b8dd04e4829a87fad5d` |
| `mealie` | mealie-recipes/mealie | `02af0b8b25e8da8c52f8bb8d038773a65bf73ce1` |

## Gold

- **Two annotators per repository**, working separately from the same brief ([`annotator-brief.md`](annotator-brief.md)). Annotator `a` runs on Claude Fable 5.2 and annotator `b` on Claude Opus. Neither is a person. Each reads only its own checkout and sees neither the detector, the table, nor the other annotator's list.
- **Their raw lists are committed** under `annotations/`, unedited.
- **Adjudication**, by the detector's author, after the detector is frozen (see below):
  - An entry both annotators list is kept, unless both give it low confidence.
  - An entry one annotator lists is kept only if the cited lines show the repository's own runtime code reaching it and it fits the brief's In rule. A low-confidence entry one annotator lists is dropped.
  - The author adds no dependency that neither annotator listed.
  - The id is the table's id where the table lists the dependency. Otherwise it is the id the annotators gave; where they differ, one is the id and the other an alias.
- **Aliases.** A gold entry lists every other id it accepts: the annotators' aliases, plus spelling variants the author adds at adjudication. Aliases are fixed before the first run.

## Scoring

As in the first study, on identity ids, pooled over cases by counting decisions. Three additions:

- A detected id that equals a gold id or one of its aliases is right. Two detected ids that match the same gold entry count once.
- A detected id that matches nothing is wrong, even if a person would say it means the same thing as a gold entry. That gold entry is also missed. No id is re-mapped after a run.
- The vendor-only rule is unchanged: a detected generic vendor, where gold names only a product of it, is neither right nor wrong.

A second, lenient score may be reported, where the author maps ids by hand after the run. It is not the verdict.

## Pass criteria

Unchanged from the first study: **pooled precision at least 0.9 and pooled recall at least 0.7.** The redesign passes only if arm 3 meets both in **each of its three runs**.

The criteria were not lowered after the first failure. A threshold moved after a miss is not a threshold.

## Freeze

The order of work protects the result from the author:

1. The annotators run in the background. Their reports name no dependency, and the author does not open their files.
2. The author builds and tunes the detector on the development set only.
3. The detector, the prompts and the model settings are committed. That commit is the freeze, and the report names it.
4. Only then does the author read the annotations, adjudicate, and commit gold.
5. The frozen detector runs on the new cases. Nothing in it changes between the freeze and the runs. If a defect stops a run (a crash, a refused request), the fix is committed and described, and every run is repeated.

## If it fails

The dependency list is not built, in this form or the first. Steps 1 to 3 of the evolution plan close: the dependency list, the extra file types that fed it, and the purpose notes. The credential deny list (2a) does not depend on this and is unaffected.

## What this will not be able to say

- **Three repositories again**, all open-source products.
- **Gold comes from Agents**, now two per repository, adjudicated by the detector's author. No person outside the project checked it.
- **One model names.** Another model, or a later version of this one, may answer differently.
- **Strict id matching understates agreement.** A right answer under an unlisted spelling counts as wrong and missed.
