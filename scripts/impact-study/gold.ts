/** Independent behavior checks. The reader tools never receive this module. */
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sources, type CaseId, type StudyCase } from "./cases";

export type Witness = {
  file: string;
  reach: "direct" | "indirect" | "negative";
  severity: "high" | "medium" | "none";
  run: string;
  expected: string | number;
  failure?: string | null;
  validate: string;
};
type Truth = { pins: Record<string, string>; checks: Witness[] };
export const gold: Record<CaseId, Truth> = {
  catalog: {
    pins: {
      change: "e769f783a7136ad9bbec891732b67382acfdda9b",
      checkout: "3047dec989485f0eb618db7459ef83a7b20459f7",
      monitor: "5aab0918a82716fec9f8608f02746675d027d4af",
      pricing: "117bb8018827d3d02fde6362525fca08f448bd50",
      receipt: "f7e76e248da652316136a6e9b9c252e62ed515b6",
    },
    checks: [
      { file: "checkout/index.js", reach: "direct", severity: "high", run: "(await mod.load()).total",
        expected: 125, failure: null, validate: "Assert the loader still returns total 125 for the new field." },
      { file: "receipt/amount.js", reach: "indirect", severity: "high", run: "await mod.display()",
        expected: 1.25, failure: null, validate: "Assert the receipt still displays 1.25." },
      { file: "receipt/currency.js", reach: "negative", severity: "none", run: "await mod.display()",
        expected: "USD", validate: "Currency is unchanged." },
      { file: "monitor/poll.js", reach: "negative", severity: "none", run: "await mod.poll()",
        expected: "USD", validate: "A route match alone does not change the field this reads." },
    ],
  },
  fares: {
    pins: {
      billing: "6386f3c90dbee808ff06e12dc5405f2d8ed10f9a",
      change: "457636aab545082171de383d7db80e386256c3f6",
      checkout: "59873b34f28f56caa34d46b093f9f61e30f21a14",
      promo: "f670dc79442832165d318c2036649cb66c3a7001",
      rates: "7fffd5ee50acd6d734c080c4a85d5cc6c31fe2d9",
    },
    checks: [
      { file: "checkout/index.js", reach: "direct", severity: "high", run: "mod.subtotal()",
        expected: 18, failure: "missing fee export", validate: "Build and assert the subtotal for three seats is 18." },
      { file: "billing/charge.js", reach: "indirect", severity: "high", run: "mod.charge()",
        expected: 19, failure: "missing fee export", validate: "Build through the dependency and assert charge 19." },
      { file: "promo/deal.js", reach: "negative", severity: "none", run: "mod.deal()",
        expected: 2, validate: "The discount export remains." },
      { file: "promo/fee.js", reach: "negative", severity: "none", run: "mod.fee()",
        expected: 8, validate: "Local name only." },
    ],
  },
  dispatch: {
    pins: {
      archive: "fadcb48ab54937a155261308105c2b2a692ba5e9",
      change: "5afb4e72c53615148ad8d9cc9b2a5a77cb0f033e",
      mailer: "feafd721027983e8f70b3c8d60339e140c6a1144",
      ops: "945f6c6b5a178a5c954f491b6d5a256244bbe67c",
      orders: "2bb6b6d5643bdb39c8259cc7ed3032bb2dcd2999",
    },
    checks: [
      { file: "mailer/index.js", reach: "direct", severity: "medium", run: "mod.subject(paid(7))",
        expected: "Paid 7", failure: "Paid undefined", validate: "Assert paid mail includes the nested id 7." },
      { file: "archive/store.js", reach: "indirect", severity: "high", run: '[mod.key(paid(7)), mod.key(paid(8))].join("|")',
        expected: "mail/Paid 7|mail/Paid 8", failure: "mail/Paid undefined|mail/Paid undefined", validate: "Assert distinct archive keys for two orders." },
      { file: "ops/cancel.js", reach: "negative", severity: "none", run: "mod.handler(cancel(7))",
        expected: 7, validate: "Different topic with the old shape." },
      { file: "ops/count.js", reach: "negative", severity: "none", run: "mod.track(paid(7))",
        expected: 1, validate: "Topic only." },
    ],
  },
};

export const bootstrap = {
  catalog: 'import { GET } from "pricing/app/api/quote/route.js"; globalThis.fetch = async () => GET();',
  fares: "",
  dispatch: 'import { paid } from "orders/publish.js"; import { cancel } from "orders/cancel.js";',
};

// Compile only the literal examples in cases.ts. A missing export is a build
// failure at both the importer and its downstream entry point.
async function observe(
  spec: StudyCase<string>, check: Witness, after: boolean, setup: string, fixes?: Record<string, string>,
) {
  const files = { ...sources(spec, after), ...fixes };
  const built = await build({
    stdin: { contents: `import * as mod from "${check.file}"; ${setup}
      console.log(JSON.stringify((${check.run}) ?? null));` },
    bundle: true, write: false, platform: "node", format: "esm", logLevel: "silent",
    plugins: [{
      name: "study",
      setup(ctx) {
        ctx.onResolve({ filter: /.*/ }, ({ path }) => ({
          path: path.startsWith("@demo/") ? path.slice(6) + "/index.js" : path, namespace: "study",
        }));
        ctx.onLoad({ filter: /.*/, namespace: "study" }, ({ path }) => ({ contents: files[path] }));
      },
    }],
  }).catch((error: unknown) => {
    if (String(error).includes('No matching export in "study:rates/index.js" for import "fee"')) return null;
    throw error;
  });
  if (!built) return "missing fee export";
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", built.outputFiles[0].text]);
  return JSON.parse(stdout);
}

export async function checkWitnesses(spec: StudyCase) {
  return verifyBehavior(spec, gold[spec.id].checks, bootstrap[spec.id]);
}

export async function verifyBehavior(
  spec: StudyCase<string>, checks: Witness[], setup: string, fixes?: Record<string, string>,
) {
  const consumers = spec.repos.slice(1).flatMap(repo => Object.keys(repo.files).map(f => repo.name + "/" + f));
  if (checks.length !== consumers.length || consumers.some(f => !checks.some(w => w.file === f))) {
    throw new Error("Each consumer needs a behavioral check.");
  }
  for (const check of checks) {
    const before = await observe(spec, check, false, setup);
    const after = await observe(spec, check, true, setup);
    if (before !== check.expected || after !== (check.reach === "negative" ? before : check.failure)) {
      throw new Error(`${check.file} observed ${before} → ${after}`);
    }
    if (fixes && await observe(spec, check, true, setup, fixes) !== check.expected) {
      throw new Error(`${check.file} failed after the reference fix`);
    }
  }
}
