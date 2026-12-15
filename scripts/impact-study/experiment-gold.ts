/** Evaluator only. No reader config or fixture imports these checks or edits. */
import { sources } from "./cases";
import { bootstrap, gold, verifyBehavior, type Witness } from "./gold";
import type { ExperimentId, Scenario } from "./scenarios";

function check(
  file: string, reach: Witness["reach"], run: string, expected: Witness["expected"], failure: Witness["failure"] = null,
): Witness {
  return {
    file, reach, run, expected, failure, severity: reach === "negative" ? "none" : "high",
    validate: "Build and verify " + run + " gives " + JSON.stringify(expected),
  };
}

export const checks: Record<ExperimentId, Witness[]> = {
  catalog: gold.catalog.checks, fares: gold.fares.checks, dispatch: gold.dispatch.checks,
  local: [check("ledger/index.js", "negative", "mod.amount()", 250)],
  routes: [
    check("mirror/app/api/status/route.js", "negative", "(await mod.GET().json()).state", "ready"),
    check("dashboard/index.js", "direct", "await mod.label()", "paid"),
    check("banner/index.js", "indirect", "await mod.text()", "Order paid", "Order undefined"),
    check("report/region.js", "negative", "await mod.region()", "west"),
    check("report/write.js", "negative", "await mod.send()", 201),
    check("health/read.js", "negative", "await mod.label()", "ready"),
  ],
  fanout: [
    check("cart/index.js", "direct", "mod.total()", 10),
    check("checkout/index.js", "indirect", "mod.due()", 11),
    check("receipts/index.js", "indirect", "mod.render()", "$11", "$NaN"),
    check("offers/index.js", "direct", "mod.deal()", 13),
    check("listings/index.js", "indirect", "mod.price()", 13),
    check("payroll/index.js", "direct", "mod.cost()", 35),
    check("returns/index.js", "direct", "mod.refund()", -10),
    check("subscriptions/index.js", "direct", "mod.annual()", 60),
    check("locale/index.js", "negative", "mod.code()", "USD"),
    check("format/index.js", "negative", "mod.unit()", "[USD]"),
    check("legacy/index.js", "negative", "mod.subtotal()", 7),
  ],
  shipments: [
    check("carrier/index.js", "direct", 'mod.reference(dispatch("a"))', "a"),
    check("labels/index.js", "indirect", '["a","b"].map(x => mod.label(dispatch(x))).join("|")',
      "track/a|track/b", "track/undefined|track/undefined"),
    check("scanner/index.js", "indirect", 'mod.scan(dispatch("a"))', "TRACK/A", "TRACK/UNDEFINED"),
    check("telemetry/sample.js", "negative", 'mod.sample(dispatch("a"))', 1),
    check("telemetry/retry.js", "negative", 'mod.retry({ topic: "shipment.failed", payload: { code: "c" } })', "c"),
  ],
  inventory: [
    check("reservation/index.js", "direct", "mod.held()", 7),
    check("store/index.js", "indirect", "String(mod.visible())", "true", "false"),
    check("sku/index.js", "negative", "mod.unit()", 1),
    check("backup/index.js", "negative", "mod.available()", 17),
    check("legacy-stock/index.js", "negative", "mod.available().count", 4),
  ],
};

const setup: Record<ExperimentId, string> = {
  ...bootstrap, local: "", fanout: "", inventory: "",
  shipments: 'import { dispatch } from "warehouse/dispatch.js";',
  routes: 'import { GET } from "orders/app/api/status/route.js"; import { GET as mirror } from "mirror/app/api/status/route.js";' +
    'globalThis.fetch = async (url, options) => options?.method === "POST" ? new Response("", {status:201}) :' +
    ' url.startsWith("https://mirror.example") ? mirror() : GET();',
};

// These are hand-written control fixes on trusted synthetic code, never model output.
const edits: Record<ExperimentId, [string, string, string][]> = {
  catalog: [["checkout/index.js", "data.cents", "data.minor"]],
  fares: [["checkout/index.js", "{ fee }", "{ seatFee as fee }"]],
  dispatch: [["mailer/index.js", "msg.data.orderId", "msg.data.order.id"]],
  local: [],
  routes: [["dashboard/index.js", ".state", ".phase"]],
  fanout: ["cart", "offers", "payroll", "returns", "subscriptions"].map(name => [name + "/index.js", ".gross", ".due"]),
  shipments: [["carrier/index.js", "e.payload.code", "e.payload.tracking.code"]],
  inventory: [["reservation/index.js", "available().count", "available().quantity"]],
};

export function verifyScenario(spec: Scenario) {
  const files = sources(spec, true);
  const fixes = Object.fromEntries(edits[spec.id].map(([path, from, to]) => {
    if (!files[path]?.includes(from)) throw new Error("Reference edit no longer applies to " + path);
    return [path, files[path].replace(from, to)];
  }));
  return verifyBehavior(spec, checks[spec.id], setup[spec.id], fixes);
}
