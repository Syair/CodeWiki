/** Only the public source files and proposed changes. No labels, outcomes or tests. */
export type CaseId = "catalog" | "fares" | "dispatch";
export type Repository = {
  name: string;
  files: Record<string, string>;
  dependency?: string;
  missingMap?: boolean;
};
export type StudyCase<Id extends string = CaseId> = {
  id: Id;
  input: "commits" | "diff" | "seeds";
  /** The first repository owns the changed file. */
  repos: Repository[];
  file: string;
  after: string;
};

export const cases: StudyCase[] = [
  {
    id: "catalog", input: "commits", file: "app/api/quote/route.js",
    repos: [
      { name: "pricing", files: {
        "app/api/quote/route.js": 'export function GET() { return Response.json({ cents: 125, currency: "USD" }); }',
      } },
      { name: "checkout", files: {
        "index.js": `export async function load() {
  const res = await fetch("/api/quote");
  const data = await res.json();
  return { total: data.cents, unit: data.currency };
}`,
      } },
      { name: "receipt", dependency: "checkout", files: {
        "amount.js": 'import { load } from "@demo/checkout";\nexport async function display() { return (await load()).total / 100; }',
        "currency.js": 'import { load } from "@demo/checkout";\nexport async function display() { return (await load()).unit; }',
      } },
      { name: "monitor", files: {
        "poll.js": 'export async function poll() { return (await (await fetch("/api/quote")).json()).currency; }',
      } },
    ],
    after: 'export function GET() { return Response.json({ minor: 125, currency: "USD" }); }',
  },
  {
    id: "fares", input: "diff", file: "index.js",
    repos: [
      { name: "rates", files: {
        "index.js": "export const fee = seats => 6 * seats;\nexport const discount = () => 2;",
      } },
      { name: "checkout", dependency: "rates", files: {
        "index.js": 'import { fee } from "@demo/rates";\nexport function subtotal() { return fee(3); }',
      } },
      { name: "billing", dependency: "checkout", files: {
        "charge.js": 'import { subtotal } from "@demo/checkout";\nexport function charge() { return subtotal() + 1; }',
      } },
      { name: "promo", dependency: "rates", files: {
        "deal.js": 'import { discount } from "@demo/rates";\nexport function deal() { return discount(); }',
        "fee.js": 'export function fee() { return 8; }',
      } },
    ],
    after: "export const seatFee = seats => 6 * seats;\nexport const discount = () => 2;",
  },
  {
    id: "dispatch", input: "seeds", file: "publish.js",
    repos: [
      { name: "orders", files: {
        "publish.js": 'export const paid = id => ({ topic: "order.paid", data: { orderId: id } });',
        "cancel.js": 'export const cancel = id => ({ topic: "order.cancelled", data: { orderId: id } });',
      } },
      { name: "mailer", missingMap: true, files: {
        "index.js": 'export const subject = msg => msg.topic === "order.paid" ? "Paid " + msg.data.orderId : null;',
      } },
      { name: "archive", dependency: "mailer", files: {
        "store.js": 'import { subject } from "@demo/mailer";\nexport const key = msg => "mail/" + subject(msg);',
      } },
      { name: "ops", files: {
        "cancel.js": 'export const handler = msg => msg.topic === "order.cancelled" ? msg.data.orderId : null;',
        "count.js": 'export const track = msg => msg.topic === "order.paid" ? 1 : 0;',
      } },
    ],
    after: 'export const paid = id => ({ topic: "order.paid", data: { order: { id } } });',
  },
];

export function sources(spec: StudyCase<string>, after: boolean): Record<string, string> {
  const files: Record<string, string> = {};
  for (const repo of spec.repos) {
    files[repo.name + "/package.json"] = JSON.stringify({
      name: "@demo/" + repo.name, type: "module", version: "1.0.0",
      ...(repo.dependency && { dependencies: { ["@demo/" + repo.dependency]: "1.0.0" } }),
    }) + "\n";
    for (const [path, text] of Object.entries(repo.files)) {
      const changed = after && repo === spec.repos[0] && path === spec.file;
      files[repo.name + "/" + path] = (changed ? spec.after : text) + "\n";
    }
  }
  return files;
}
