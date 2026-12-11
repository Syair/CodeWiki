import { expect, it } from "vitest";
import { score } from "./score";

it("separates a reach error from a missed impact and a true negative", () => {
  const item = { file: "checkout/index.js", reach: "indirect", edit: "adapt", test: "load" };
  const result = score("catalog", JSON.stringify({
    impacts: [item, item, { ...item, file: "monitor/poll.js" }], gaps: [],
  }));
  expect(result.direct.missed).toEqual([{ file: item.file, severity: "high" }]);
  expect(result.indirect.extra).toEqual([item.file, "monitor/poll.js"]);
  expect(result.all).toEqual({
    tp: 1, missed: [{ file: "receipt/amount.js", severity: "high" }], extra: ["monitor/poll.js"],
  });
  expect(() => score("catalog", "interrupted")).toThrow();
});
