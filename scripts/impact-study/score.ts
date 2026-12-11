import { z } from "zod";
import type { CaseId } from "./cases";
import { gold } from "./gold";

const response = z.object({
  impacts: z.array(z.object({
    file: z.string(), reach: z.enum(["direct", "indirect"]), edit: z.string(), test: z.string(),
  })),
  gaps: z.array(z.string()),
});

/** Micro-aggregate the counts, never count a duplicate twice or score an empty prediction as perfect. */
export function score(id: CaseId, text: string) {
  const answer = response.parse(JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")));
  function evaluate(reach: "direct" | "indirect" | "all") {
    const expected = gold[id].checks.filter(w => w.reach !== "negative" && (reach === "all" || w.reach === reach));
    const claimed = new Set(answer.impacts.filter(i => reach === "all" || i.reach === reach)
      .map(i => i.file.replaceAll("\\", "/").replace(/^\.\//, "")));
    const missed = expected.filter(w => !claimed.has(w.file)).map(({ file, severity }) => ({ file, severity }));
    const extra = [...claimed].filter(path => !expected.some(w => w.file === path));
    return { tp: expected.length - missed.length, missed, extra };
  }
  return { direct: evaluate("direct"), indirect: evaluate("indirect"), all: evaluate("all") };
}
