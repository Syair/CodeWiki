import sys, yaml, glob, re, subprocess

S = sys.argv[1]
repo = sys.argv[2]
cands = {}
for f in ("candidates.yaml", "candidates-r2.yaml"):
    for c in yaml.safe_load(open(f"{S}/{f}"))["cases"]:
        cands[c["id"]] = c
gold = {}
for f in sorted(glob.glob(f"{S}/gold-*.yaml")):
    for g in yaml.safe_load(open(f))["cases"]:
        gold[g["id"]] = g

routed = [l.split(" | ")[0] for f in ("screen.txt", "screen-r2.txt") for l in open(f"{S}/{f}") if " | routed | " in l]
missing = [i for i in routed if i not in gold]
if missing:
    sys.exit(f"no gold for {missing}")

def ids(x):
    return x or []

def q(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'

def page_lines(entries):
    return "".join(f"          - {e['id']} # {e['slug']}\n" for e in entries)

# COD-214's four held-out routed cases, verbatim.
c214 = open(f"{repo}/bench/experiments/cod-214/qa-manifest.yaml").read()
keep = ["qa-api-dns-rebinding-guard-location", "qa-bin-crlf-pack-guard-location",
        "qa-frontmatter-sha-sci-notation-guard", "qa-security-headers-csp-dev-vs-prod"]
blocks = re.split(r"(?m)^(?=  - id: )", c214.split("\ncases:\n", 1)[1])
old = [b for b in blocks if any(b.startswith(f"  - id: {k}\n") for k in keep)]
assert len(old) == 4, len(old)

out = ["""# COD-215 evaluation set: Ask routing (ADR-0069) on held-out questions.
#
# Every case is a held-out code-location question the routing policy routes
# (`pnpm bench:screen-routing`, no Agent call). The first four are COD-214's
# held-out routed questions, copied verbatim. The rest were written for
# COD-215 over seeded, disjoint slices of the anchor's Pages that no earlier
# question's gold touches, screened, then annotated: two annotators answered
# each from the code at the anchor independently, and an adjudicator chose
# the required and acceptable Pages. Each case's `reason` is the adjudication.
# Candidates and screens are under bench/experiments/cod-215/.
#
# `kind` and `reason` are the annotation: nothing in a run reads them.

version: 1
anchor: 0d5ad65
scorerVersion: 1

cases:
"""]
out += old
dropped = []
for i in routed:
    g = gold[i]
    if g.get("ambiguous"):
        dropped.append(i)
        continue
    c = cands[i]
    reason = " ".join(g["reason"].split())
    body = f"""  - id: {i}
    workflow: qa
    sets: [blessed]
    kind: locate
    question: {q(c['question'])}
    gold:
      pages:
        required:
{page_lines(ids(g['required']))}"""
    if ids(g.get("acceptable")):
        body += "        acceptable:\n" + page_lines(g["acceptable"])
    body += f"    reason: {q(reason)}\n"
    out.append(body)
open(f"{repo}/bench/experiments/cod-215/qa-manifest.yaml", "w").write("".join(out).rstrip("\n") + "\n")
print("cases", 4 + len(routed) - len(dropped), "dropped", dropped)
