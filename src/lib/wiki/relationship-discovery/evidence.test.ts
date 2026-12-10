import { describe, expect, it } from "vitest";
import { createEvidenceRetrieval, MAX_RETRIEVAL_ATTEMPTS, MAX_RETRIEVAL_CHARS, type SealedRoster } from "./evidence";
import { checkDiscoveryAnswer, DiscoveryAnswerSchema, type Decision } from "./proposal";

const candidateId = "c_" + "1".repeat(64);
const evidenceId = "e_" + "1".repeat(64);
const secondCandidate = "c_" + "2".repeat(64);
const secondEvidence = "e_" + "2".repeat(64);
const method = "read_relationship_evidence";
const args = { candidateId, evidenceId, side: "caller" };

function tool(code: string, signal = new AbortController().signal) {
  const roster: SealedRoster = new Map([[candidateId, new Map([[evidenceId, {
    caller: { code, truncated: false },
    route: { code: "route()", truncated: true },
  }]])]]);
  return createEvidenceRetrieval(signal)(roster);
}

describe("sealed discovery retrieval", () => {
  it.each([
    ["alias key", JSON.stringify({ candidateID: candidateId, evidenceId, side: "caller" })],
    ["escaped key", JSON.stringify(args).replace("candidateId", "\\u0063andidateId")],
    ["duplicate key", JSON.stringify(args).replace("{", '{"side":"route",')],
    ["path escape", JSON.stringify({ ...args, path: "../../../private" })],
    ["path selector", JSON.stringify({ ...args, side: "src/alias.ts" })],
    ["foreign candidate", JSON.stringify({ ...args, candidateId: secondCandidate })],
    ["foreign evidence", JSON.stringify({ ...args, evidenceId: secondEvidence })],
    ["prototype field", JSON.stringify(args).replace("{", '{"__proto__":{},')],
    ["invalid JSON", "{invalid"],
    ["oversized argument", JSON.stringify(args) + " ".repeat(1024)],
  ])("rejects a hostile %s before returning source", async (_label, raw) => {
    const executor = tool("source");
    expect(JSON.parse(await executor.execute(method, raw))).toEqual({ ok: false, reason: "Evidence request refused." });
    expect(JSON.parse(await executor.execute(method, JSON.stringify(args)))).toEqual({
      ok: true, untrustedSource: "source", truncated: false,
    });
  });

  it("charges rejected requests and refuses an oversized call batch before any execution", async () => {
    const executor = tool("source");
    expect(() => executor.reserveCalls!(MAX_RETRIEVAL_ATTEMPTS + 1)).toThrow("budget");
    for (let i = 0; i < MAX_RETRIEVAL_ATTEMPTS - 1; i++) await executor.execute("read_file", "{}");
    expect(() => executor.reserveCalls!(2)).toThrow("budget");
    await expect(executor.execute(method, JSON.stringify(args))).resolves.toContain('"ok":true');
    await expect(executor.execute(method, JSON.stringify(args))).rejects.toMatchObject({ limit: "retrieval-limit" });
  });

  it("bounds aggregate serialized results, including rejection messages", async () => {
    const executor = tool('"'.repeat(1_200));
    const results: string[] = [];
    for (let i = 0; i < MAX_RETRIEVAL_ATTEMPTS; i++) results.push(await executor.execute(method, JSON.stringify(args)));
    expect(results.some((result) => JSON.parse(result).ok)).toBe(true);
    expect(results.some((result) => !JSON.parse(result).ok)).toBe(true);
    expect(results.reduce((sum, result) => sum + JSON.stringify(result).length, 0)).toBeLessThanOrEqual(MAX_RETRIEVAL_CHARS);
  });

  it("honors cancellation before returning a sealed range", async () => {
    const controller = new AbortController();
    const executor = tool("source", controller.signal);
    const read = executor.execute(method, JSON.stringify(args));
    controller.abort();
    await expect(read).rejects.toThrow(/abort/i);
  });
});

describe("Discovery Agent decision roster", () => {
  const roster = new Map([[candidateId, new Set([evidenceId])], [secondCandidate, new Set([secondEvidence])]]);
  const valid: Decision = { candidateId, evidenceIds: [evidenceId], decision: "connection", justification: "A request and a route." };
  it.each([
    ["mismatched evidence", [{ ...valid, evidenceIds: [secondEvidence] }]],
    ["invented evidence", [{ ...valid, evidenceIds: ["e_" + "f".repeat(64)] }]],
    ["foreign candidate", [{ ...valid, candidateId: "c_" + "f".repeat(64) }]],
    ["duplicate decisions", [valid, valid]],
    ["duplicate evidence", [{ ...valid, evidenceIds: [evidenceId, evidenceId] }]],
    ["missing cited pair", [{ ...valid, evidenceIds: [] }]],
    ["blank justification", [{ ...valid, justification: "  " }]],
  ])("rejects %s", (_label, decisions) => {
    expect(checkDiscoveryAnswer(DiscoveryAnswerSchema.parse({ decisions }), roster)).toHaveProperty("errors");
  });

  it("rejects caller-supplied persistence fields and accepts a partial roster", () => {
    for (const field of ["from", "to", "verb", "path", "hash", "connectionId", "approved"]) {
      expect(DiscoveryAnswerSchema.safeParse({ decisions: [{ ...valid, [field]: "invented" }] }).success).toBe(false);
    }
    expect(checkDiscoveryAnswer({ decisions: [valid] }, roster)).toEqual({ value: new Map([[candidateId, valid]]) });
  });
});
