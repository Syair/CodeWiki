/** Recompute the model-free table from either the archived or latest raw rows. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const input = process.argv[2] ?? new URL("./offline.jsonl", import.meta.url);
const rows = (await readFile(input, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
const failed = rows.filter(r => r.status !== "ok");
for (const row of failed) console.log(row.case, row.phase, row.status, row.stage);
assert.equal(failed.length, 0, "Resolve or report failed trials before using totals");
assert.equal(rows.length, 16);
assert.equal(new Set(rows.map(row => row.run)).size, 1);
assert.equal(new Set(rows.map(row => JSON.stringify(row.machine))).size, 1);
assert.equal(new Set(rows.map(row => [row.case, row.phase].join("/"))).size, 16);

const cold = rows.filter(r => r.phase === "cold");
const warm = rows.filter(r => r.phase === "warm");
assert.equal(cold.length, 8);
assert.equal(warm.length, 8);
const controls = rows.filter(row => row.independentSearch);
assert.ok(!controls.length || controls.length === rows.length);
const sum = (data, f) => data.reduce((total, r) => total + f(r), 0);
const median = xs => {
  const sorted = [...xs].sort((a, b) => a - b);
  return (sorted[Math.floor((xs.length - 1) / 2)] + sorted[Math.floor(xs.length / 2)]) / 2;
};
const fields = ["files", "entries", "bytes", "nodes", "edges", "paths"];
const work = call => fields.map(field => call.analyses[0][field]);
const calls = [];
for (const row of rows) {
  assert.equal(row.schema, "workspace-impact-progressive/offline-1");
  assert.ok(row.hint.payloadBytes <= 3072 && row.expand.payloadBytes <= 6144);
  if (row.auto) assert.ok(row.auto.payloadBytes <= 3072);
  for (const call of [row.summary, row.hint, row.detail, row.expand, row.auto].filter(Boolean)) {
    assert.equal(call.analyses.length, 1);
    assert.deepEqual(work(call), work(row.hint));
    assert.ok(call.gitProcesses > 0);
    assert.equal(call.httpRequests + call.modelCLIs, 0);
    calls.push(call);
  }
}
console.table(cold.map(row => {
  const repeat = warm.find(r => r.case === row.case);
  assert.equal(row.change, repeat.change);
  assert.equal(row.snapshot, repeat.snapshot);
  assert.notEqual(row.order, repeat.order);
  for (const key of ["search", "independentSearch", "currentAnchors", "policy", "omitted", "expansionOmitted"]) {
    assert.deepEqual(row[key], repeat[key]);
  }
  return {
    case: row.case, members: row.repositories, summary: row.summary.payloadBytes,
    hint: row.hint.payloadBytes, expand: row.expand.payloadBytes, shown: row.candidates,
    omitted: row.omitted.candidates, firstMs: row.hint.ms, repeatMs: repeat.hint.ms,
  };
}));

const totals = {};
for (const op of ["summary", "hint", "detail", "expand", "auto"]) {
  const data = rows.map(row => row[op]).filter(Boolean);
  totals[op] = {
    calls: data.length, bytes: sum(data, x => x.payloadBytes), exposedBytes: sum(data, x => x.viewBytes),
    ms: sum(data, x => x.ms), medianMs: median(data.map(x => x.ms)), git: sum(data, x => x.gitProcesses),
  };
}
console.table(totals);
console.table([...new Set(rows.map(r => r.stratum))].map(stratum => {
  const paired = rows.filter(r => r.stratum === stratum);
  const changes = paired.filter(r => r.phase === "cold");
  return {
    stratum, changes: changes.length,
    summaryBytes: sum(paired, r => r.summary.payloadBytes), hintBytes: sum(paired, r => r.hint.payloadBytes),
    summaryMs: sum(paired, r => r.summary.ms), hintMs: sum(paired, r => r.hint.ms),
    witnesses: sum(changes, r => r.behavioralWitnesses), partial: paired.filter(r => r.hintStatus === "partial").length,
  };
}));
const stages = Object.fromEntries(Object.keys(rows[0].hint.analyses[0].stages)
  .map(key => [key, sum(rows, row => row.hint.analyses[0].stages[key])]));
const stageTotal = sum(Object.values(stages), x => x);
console.log({
  calls: calls.length, git: sum(calls, x => x.gitProcesses),
  byteReduction: 1 - totals.hint.bytes / totals.summary.bytes,
  timeRatio: totals.hint.ms / totals.summary.ms, over2s: cold.filter(row => row.hint.ms > 2000).length,
  scopeAndVerification: (stages.scope + stages.verification) / stageTotal, stages,
  prepMs: sum(cold, r => r.prepMs), mapMs: sum(cold, r => r.mapMs),
  unknown: rows.filter(row => row.omitted.unknown).length, overflow: rows.filter(row => row.overflow).length,
});
for (const stage of ["currentAnchors", "search", ...(controls.length ? ["independentSearch"] : [])]) {
  const data = cold.map(r => stage === "currentAnchors" ? r.currentAnchors : r[stage].coverage);
  console.log(stage, Object.fromEntries(["direct", "indirect", "negative"].map(k => [k, {
    surfaced: sum(data, r => r[k].surfaced), total: sum(data, r => r[k].total), highMisses: sum(data, r => r[k].highMisses),
  }])));
}
if (controls.length) console.log("Search comparison", {
  unchanged: cold.filter(r => JSON.stringify(r.search.files) === JSON.stringify(r.independentSearch.files)).length,
  onlyWithHint: sum(cold, r => r.search.files.filter(path => !r.independentSearch.files.includes(path)).length),
  onlyWithoutHint: sum(cold, r => r.independentSearch.files.filter(path => !r.search.files.includes(path)).length),
});
