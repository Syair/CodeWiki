import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseImpactJson, readImpactInput } from "./impact-input";

describe("impact JSON on standard input (COD-324)", () => {
  it.each([0, 1, 2])("reads seeds behind %i byte-order marks, as Windows PowerShell can pipe them", async (marks) => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const bytes = Buffer.concat([...Array.from({ length: marks }, () => bom), Buffer.from('[{"kind":"file","path":"a.ts"}]' + String.fromCharCode(13, 10))]);
    const io = { stdout: () => {}, stderr: () => {}, cwd: process.cwd(), env: {}, interactive: false, stdin: Readable.from([bytes]) };
    expect(parseImpactJson(await readImpactInput("-", 1024, io))).toEqual([{ kind: "file", path: "a.ts" }]);
  });

  it("still refuses a byte-order mark inside the JSON", () => {
    expect(() => parseImpactJson('[' + String.fromCharCode(0xfeff) + '1]')).toThrow("Expected valid JSON input.");
  });
});
