import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cases } from "./cases";
import { gold } from "./gold";
import { budgets } from "./impact";
import { readResults, results } from "./report";

const folder = join(process.cwd(), "bench", "workspace-impact");
const records = join(folder, "trials.jsonl");

it("reproduces the pilot accounting and per-reach results without an Agent", async () => {
  const rows = await readResults(records);
  for (const arm of ["A", "B"]) {
    const group = rows.filter(row => row.arm === arm);
    expect(group).toHaveLength(6);
    for (const row of group) {
      for (const score of [row.direct, row.indirect]) expect(score).toEqual({ tp: 1, missed: [], extra: [] });
    }
    const sums = (["input", "output", "ms", "tools", "turns", "summaryMs", "primingMs"] as const)
      .map(key => group.reduce((sum, row) => sum + row[key], 0));
    expect(sums).toEqual(arm === "A" ? [29944, 3335, 39486, 17, 23, 0, 0] : [98177, 3312, 51125, 22, 22, 7741, 3923]);
  }
});

it("refuses missing, duplicate or mismatched trial conditions", async () => {
  const lines = (await readFile(records, "utf8")).trim().split(/\r?\n/);
  expect(() => results(lines.slice(1).join("\n"))).toThrow("Incomplete");
  expect(() => results([lines[1], ...lines.slice(1)].join("\n"))).toThrow("duplicate");
  const first = JSON.parse(lines[0]);
  const mutate = (over: object) => results([JSON.stringify({ ...first, ...over }), ...lines.slice(1)].join("\n"));
  expect(() => mutate({ summary: { ms: 1 } })).toThrow("condition");
  expect(() => mutate({ priming: { ms: 1 } })).toThrow("priming");
  expect(() => mutate({ calls: [{ tool: "detail", error: false }] })).toThrow("Unexpected detail");
});

it("ties each recorded budget and phase to the case's pinned checkout", async () => {
  const rows = (await readFile(join(folder, "offline.jsonl"), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
  expect(rows).toHaveLength(cases.length * Object.keys(budgets).length * 2);
  for (const spec of cases) {
    const pins = gold[spec.id].pins;
    for (const budget of Object.keys(budgets)) {
      const pair = rows.filter(row => row.case === spec.id && row.budget === budget);
      expect(pair.map(row => row.phase)).toEqual(["cold", "warm"]);
      for (const row of pair) {
        expect(row.members).toHaveLength(spec.repos.length);
        for (const [index, repo] of spec.repos.entries()) {
          const expected = index === 0 && spec.input === "commits" ? pins.change : pins[repo.name];
          expect(row.members).toContainEqual([repo.name, expected, false, !repo.missingMap]);
        }
        expect(row.omittedItems === 0).toBe(budget !== "narrow");
        if (budget === "defaults") expect([row.omittedEvidence, row.omittedPaths]).toEqual([0, 0]);
      }
    }
  }
});
