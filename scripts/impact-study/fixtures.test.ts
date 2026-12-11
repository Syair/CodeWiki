import { describe, expect, it } from "vitest";
import { cases, materialize } from "./fixtures";
import { checkWitnesses, gold } from "./gold";

describe("cross-member impact study", () => {
  for (const spec of cases) {
    it(`replays ${spec.id} and independently verifies every positive and negative`, { timeout: 45_000 }, async () => {
      const fixture = await materialize(spec);
      try {
        expect(fixture.diff).toContain(spec.file);
        expect(fixture.pins).toEqual(gold[spec.id].pins);
        await checkWitnesses(spec);
      } finally {
        await fixture.dispose();
      }
    });
  }
});
