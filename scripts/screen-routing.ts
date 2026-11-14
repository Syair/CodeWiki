/**
 * COD-215: which questions would Ask's routing policy (ADR-0069) take? Builds
 * each question's routed EvidencePack at the manifest's anchor and runs
 * `decideAskRoute` exactly as Ask does. Makes no Agent call, so a study can
 * pick its routed questions before any trial runs and before any gold is
 * written.
 *
 *   pnpm bench:screen-routing <file.yaml> [--anchor <sha>]
 *
 * The file is a manifest, or any YAML with `cases: [{ id, question }]`; the
 * anchor comes from its `anchor` unless given.
 */

import { readFile } from "node:fs/promises";
import process from "node:process";
import { parse as parseYaml } from "yaml";

import { withAnchor } from "@/lib/bench/anchor";
import { askEvidencePack } from "@/lib/evidence/ask-evidence";
import { rankedPages } from "@/lib/evidence/pack";
import {
  DEFAULT_ASK_ROUTING_POLICY,
  FROZEN_ASK_CONFIGURATION,
  awaitsRetrieval,
  decideAskRoute,
} from "@/lib/wiki/ask/ask-routing";
import { ROUTED_EVIDENCE } from "@/lib/wiki/ask/ask";

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("usage: pnpm bench:screen-routing <file.yaml> [--anchor <sha>]");
    return 2;
  }
  const doc = parseYaml(await readFile(file, "utf8")) as {
    anchor?: string;
    cases?: { id: string; question: string }[];
  };
  const anchorAt = args.indexOf("--anchor");
  const sha = anchorAt !== -1 ? args[anchorAt + 1] : doc.anchor;
  if (!sha) {
    console.error("error: no anchor: pass --anchor or give the file an `anchor`");
    return 2;
  }
  const cases = doc.cases ?? [];

  await withAnchor(process.cwd(), sha, async (anchor) => {
    const target = { cwd: anchor.root, wikiDir: anchor.wikiDir };
    console.log("id | route | reasons | confidence | top | margin | kinds | top Page");
    console.log("--- | --- | --- | --- | --- | --- | --- | ---");
    let routed = 0;
    for (const c of cases) {
      const input = { question: c.question, transcriptTurns: 0, agent: { ...FROZEN_ASK_CONFIGURATION }, enabled: true };
      let decision = decideAskRoute({ ...input, retrieval: null }, DEFAULT_ASK_ROUTING_POLICY);
      let top: string | null = null;
      if (awaitsRetrieval(decision)) {
        const pack = await askEvidencePack(target, c.question, ROUTED_EVIDENCE).catch(() => null);
        const ranked = pack ? rankedPages(pack) : null;
        top = ranked?.[0]?.page ?? null;
        decision = decideAskRoute({ ...input, retrieval: ranked }, DEFAULT_ASK_ROUTING_POLICY);
      }
      if (decision.route === "routed") routed += 1;
      const f = decision.features;
      console.log(
        [c.id, decision.route, decision.reasons.join(","), decision.confidence, f.topScore, f.margin, f.kinds.join("+"), top ?? "—"].join(" | "),
      );
    }
    console.log(`\nrouted ${routed}/${cases.length}`);
  });
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? `error: ${err.message}` : err);
    process.exit(1);
  },
);
