/** Authored synthetic fixtures: no private repository content and no claimed human gold labels. */
import type { AliasPair, FrontierEntry } from "@/lib/wiki/planning/handoff-frontier";
import type { PlanningSlice } from "@/lib/wiki/planning/planning-slices";
export const frontierCases = [
  { kind: "http", a: "POST /api/orders", b: "POST /api/orders (order creation)", expected: "same", reason: "Same method and literal route; parenthetical is descriptive." },
  { kind: "event", a: "invoice.finalized", b: "event: invoice.finalized", expected: "same", reason: "Same literal event identifier with channel description." },
  { kind: "contract", a: "SessionToken { tokenId, familyId }", b: "SessionToken contract (tokenId, familyId)", expected: "same", reason: "Same named contract and fields." },
  { kind: "http", a: "GET /api/orders", b: "POST /api/orders", expected: "different", reason: "Different HTTP methods are different endpoints." },
  { kind: "queue", a: "payments.settled.v1", b: "payments.settled.v2", expected: "different", reason: "Distinct versioned topic identifiers." },
  { kind: "contract", a: "file: .cache/planning.json", b: "file: .cache/handoff.json", expected: "different", reason: "Distinct literal persisted files." },
  { kind: "http", a: "POST /api/orders", b: "POST /api/orders/submit", expected: "insufficient_evidence", reason: "No rewrite or alias binding is supplied." },
  { kind: "contract", a: "SessionToken", b: "resolveSessionToken()", expected: "insufficient_evidence", reason: "A type and a resolver name do not establish a shared concrete contract." },
] as const;
export function fixturePairs(): AliasPair[] {
  return frontierCases.map((row, index) => {
    const endpoint = (key: string, direction: FrontierEntry["direction"]): FrontierEntry => ({
      id: `${index}-${direction}`, kind: row.kind, key, direction, sourceSliceId: direction,
      sourceAreaIds: [direction], citedPaths: [`src/${direction}.ts`], evidenceFingerprint: "fixture-v1",
      counterpartCandidates: [], state: "unmatched", lastObservedRun: "fixture", observedRuns: 1,
    });
    return { a: endpoint(row.a, "emit"), b: endpoint(row.b, "consume") };
  });
}
export const sourceFiles: Record<string, string> = {
  "src/tokens/store.ts": `export type Token = { id: string; familyId: string; expiresAt: number; used: boolean; revoked: boolean };
export const tokens = new Map<string, Token>();
export function revokeFamily(familyId: string) {
  for (const token of tokens.values()) if (token.familyId === familyId) token.revoked = true;
}
`,
  "src/audit/session-events.ts": `export type SessionEvent = { kind: 'rotated' | 'replay'; familyId: string; at: number };
export const events: SessionEvent[] = [];
export function audit(event: SessionEvent) { events.push(event); }
`,
  "src/tokens/rotate.ts": `import { tokens, revokeFamily } from './store';
import { audit } from '../audit/session-events';
export function rotate(oldId: string, newId: string, now: number): string {
  const old = tokens.get(oldId);
  if (!old || old.revoked || old.expiresAt <= now) throw new Error('invalid token');
  if (old.used) {
    revokeFamily(old.familyId);
    audit({ kind: 'replay', familyId: old.familyId, at: now });
    throw new Error('token replay');
  }
  old.used = true;
  tokens.set(newId, { ...old, id: newId, used: false, expiresAt: now + 3600000 });
  audit({ kind: 'rotated', familyId: old.familyId, at: now });
  return newId;
}
`,
};
export function fixtureSlice(): PlanningSlice {
  const distractions = ["Parcel delivery", "Invoice printing", "Image resizing", "Theme selection", "Calendar exports",
    "Audio encoding", "Warehouse inventory", "Shipping rates", "Product reviews", "Search synonyms"];
  return {
    id: "area:session-rotation", kind: "area", areaIds: ["auth"], areaTitles: ["Session management"],
    seedGaps: ["src/tokens/rotate.ts", "src/audit/session-events.ts"], contextFiles: ["src/tokens/store.ts"],
    edges: [{ from: "src/tokens/rotate.ts", to: "src/tokens/store.ts", weight: 1 },
      { from: "src/tokens/rotate.ts", to: "src/audit/session-events.ts", weight: 1 }],
    areaContext: [{ id: "auth", title: "Session management", type: "overview", role: "area", parent: null,
      purpose: "Session tokens, their lifetimes and audit events. The rotation and replay detection flow is not documented yet." }],
    nearbyPages: [
      { id: "creation", title: "Session creation", type: "flow", role: "content", parent: "auth",
        purpose: "Initial login issues a token family. This page covers initial issuance only; it does not document token rotation, reuse detection or audit events." },
      ...distractions.map((title, i) => ({ id: `optional-${i}`, title, type: "module" as const, role: "content" as const, parent: null,
        purpose: `${title} concerns an independent subsystem. Its configuration, storage format and user-visible behavior are described here. It has no session, login, token, account identity or security-audit functionality.` })),
    ], priority: { uniqueGaps: 2, degree: 2, areaCount: 1 },
  };
}
