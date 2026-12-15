import type { ImpactSignals } from "@/lib/wiki/workspace-impact/hint-schema";
import { cases, type CaseId, type Repository, type StudyCase } from "./cases";

export type ExperimentId = CaseId | "local" | "routes" | "fanout" | "shipments" | "inventory";
export type Scenario = StudyCase<ExperimentId> & { callerObservations?: ImpactSignals };

function consumer(name: string, dependency: string, source: string): Repository {
  return { name, dependency, files: { "index.js": source } };
}

const local: Scenario = {
  id: "local", file: "index.js", input: "commits",
  callerObservations: { scope: "local", risk: "low", consumers: "known" },
  repos: [
    { name: "units", files: { "index.js": "const scale = 100;\nexport const cents = x => Math.round(x * scale);" } },
    consumer("ledger", "units", 'import { cents } from "@demo/units"; export const amount = () => cents(2.50);'),
  ],
  after: "export const cents = x => Math.round(100 * x);",
};

const route = "app/api/status/route.js";
const routes: Scenario = {
  id: "routes", file: route, input: "commits",
  repos: [
    { name: "orders", files: { [route]: 'export function GET() { return Response.json({ state: "paid", region: "west" }); }' } },
    { name: "mirror", files: { [route]: 'export function GET() { return Response.json({ state: "ready" }); }' } },
    { name: "dashboard", files: {
      "index.js": 'export async function label() { return (await (await fetch("/api/status")).json()).state; }',
    } },
    consumer("banner", "dashboard", 'import { label } from "@demo/dashboard"; export async function text() { return "Order " + await label(); }'),
    { name: "report", files: {
      "region.js": 'export async function region() { return (await (await fetch("/api/status")).json()).region; }',
      "write.js": 'export async function send() { return (await fetch("/api/status", { method: "POST" })).status; }',
    } },
    { name: "health", files: {
      "read.js": 'export async function label() { return (await (await fetch("https://mirror.example/api/status")).json()).state; }',
    } },
  ],
  after: 'export function GET() { return Response.json({ phase: "paid", region: "west" }); }',
};

const fanout: Scenario = {
  id: "fanout", input: "diff", file: "index.js",
  repos: [
    { name: "tariff", files: { "index.js": 'export const quote = n => ({ gross: n * 5, currency: "USD" });' } },
    consumer("cart", "tariff", 'import { quote } from "@demo/tariff"; export const total = () => quote(2).gross;'),
    consumer("checkout", "cart", 'import { total } from "@demo/cart"; export const due = () => total() + 1;'),
    consumer("receipts", "checkout", 'import { due } from "@demo/checkout"; export const render = () => "$" + due();'),
    consumer("offers", "tariff", 'import { quote } from "@demo/tariff"; export const deal = () => quote(3).gross - 2;'),
    consumer("listings", "offers", 'import { deal } from "@demo/offers"; export const price = () => deal();'),
    consumer("payroll", "tariff", 'import { quote } from "@demo/tariff"; export const cost = () => quote(7).gross;'),
    consumer("returns", "tariff", 'import { quote } from "@demo/tariff"; export const refund = () => -quote(2).gross;'),
    consumer("subscriptions", "tariff", 'import { quote } from "@demo/tariff"; export const annual = () => 12 * quote(1).gross;'),
    consumer("locale", "tariff", 'import { quote } from "@demo/tariff"; export const code = () => quote(4).currency;'),
    consumer("format", "locale", 'import { code } from "@demo/locale"; export const unit = () => "[" + code() + "]";'),
    consumer("legacy", "tariff", 'const quote = () => ({ gross: 7 }); export const subtotal = () => quote().gross;'),
  ],
  after: 'export const quote = n => ({ due: n * 5, currency: "USD" });',
};

const shipments: Scenario = {
  id: "shipments", input: "seeds", file: "dispatch.js",
  repos: [
    { name: "warehouse", files: {
      "dispatch.js": 'export const dispatch = code => ({ topic: "shipment.sent", payload: { code } });',
    } },
    { name: "carrier", missingMap: true, files: {
      "index.js": 'export const reference = e => e.topic === "shipment.sent" ? e.payload.code : null;',
    } },
    consumer("labels", "carrier", 'import { reference } from "@demo/carrier"; export const label = e => "track/" + reference(e);'),
    consumer("scanner", "labels", 'import { label } from "@demo/labels"; export const scan = e => label(e).toUpperCase();'),
    { name: "telemetry", files: {
      "sample.js": 'export const sample = e => Number(e.topic === "shipment.sent");',
      "retry.js": 'export const retry = e => e.topic === "shipment.failed" && e.payload.code;',
    } },
  ],
  after: 'export const dispatch = code => ({ topic: "shipment.sent", payload: { tracking: { code } } });',
};

const inventory: Scenario = {
  id: "inventory", input: "commits", file: "index.js",
  repos: [
    { name: "stock", files: { "index.js": "export const available = () => ({ count: 9, unit: 1 });" } },
    consumer("reservation", "stock", 'import { available } from "@demo/stock"; export const held = () => available().count - 2;'),
    consumer("store", "reservation", 'import { held } from "@demo/reservation"; export const visible = () => held() > 0;'),
    { ...consumer("sku", "stock", 'import { available } from "@demo/stock"; export const unit = () => available().unit;'), missingMap: true },
    { name: "backup", files: { "index.js": "export const available = () => 17;" } },
    { name: "legacy-stock", files: { "index.js": "export const available = () => ({ count: 4 });" } },
  ],
  after: "export const available = () => ({ quantity: 9, unit: 1 });",
};

export const scenarios: Scenario[] = [...cases, local, routes, fanout, shipments, inventory];
export const strata: Record<ExperimentId, string> = {
  catalog: "http", fares: "packages", dispatch: "events", local: "local", routes: "http",
  fanout: "fanout", shipments: "events", inventory: "uncertain",
};
