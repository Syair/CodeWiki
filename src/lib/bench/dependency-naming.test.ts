import { describe, expect, it } from "vitest";
import type { DependencyDetection, DependencyEvidence } from "@/lib/code/dependencies/detect";
import { listDependencies, nameCandidatesOf, type Naming } from "./dependency-naming";

const manifest = (name: string, dev = false): DependencyEvidence => ({
  path: "package.json",
  line: 1,
  source: "manifest",
  ecosystem: "npm",
  package: name,
  ...(dev ? { dev: true as const } : {}),
});

const detection: DependencyDetection = {
  dependencies: [
    { identity: { id: "gcp", name: "Google Cloud", kind: "cloud" }, evidence: [manifest("@google-cloud/kms")] },
    { identity: { id: "datadog", name: "Datadog", kind: "service" }, evidence: [manifest("@datadog/pprof", true)] },
    { identity: { id: "stripe", name: "Stripe", kind: "service" }, evidence: [manifest("stripe")] },
  ],
  unidentified: [
    { ecosystem: "npm", name: "inngest", evidence: [manifest("inngest")] },
    { ecosystem: "npm", name: "vitest", evidence: [manifest("vitest", true)] },
  ],
  hosts: [{ host: "api.github.com", evidence: [{ path: "a.ts", line: 3 }] }],
  scanned: { manifests: 1, sources: 1 },
};

describe("nameCandidatesOf", () => {
  it("asks about runtime packages outside the table, and about a package the table knows only by vendor", () => {
    expect(nameCandidatesOf(detection, { hosts: false })).toEqual([
      { type: "package", ecosystem: "npm", name: "inngest" },
      { type: "package", ecosystem: "npm", name: "@google-cloud/kms" },
    ]);
  });

  it("adds hosts only when asked", () => {
    expect(nameCandidatesOf(detection, { hosts: true }).at(-1)).toEqual({ type: "host", name: "api.github.com" });
  });
});

describe("listDependencies", () => {
  it("joins the table's answers with the Agent's and drops a development-only declaration", () => {
    const namings: Naming[] = [
      {
        candidate: { type: "package", ecosystem: "npm", name: "inngest" },
        identity: { id: "inngest", name: "Inngest", kind: "queue" },
      },
      { candidate: { type: "host", name: "api.github.com" }, identity: { id: "github", name: "GitHub", kind: "service" } },
      { candidate: { type: "host", name: "docs.stripe.com" }, identity: null },
    ];
    expect(listDependencies(detection, namings).map(({ identity, via }) => `${identity.id}:${via.join("+")}`)).toEqual([
      "gcp:table",
      "github:host",
      "inngest:package",
      "stripe:table",
    ]);
  });
});
