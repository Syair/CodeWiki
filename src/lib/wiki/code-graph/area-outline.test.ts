import { describe, expect, it } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import { extractJsonBlock, nameAreas } from "./area-outline";
import type { Area } from "./cluster";

const areas: Area[] = [
  { id: 0, files: ["src/lib/wiki/generate-page.ts"] },
  { id: 1, files: ["src/lib/drift/check.ts"] },
];

const goodJson = JSON.stringify({
  areas: [
    { id: 0, title: "Page generation", purpose: "Writes wiki pages." },
    { id: 1, title: "Drift detection", purpose: "Checks freshness." },
  ],
});

const fence = (json: string) => "```json\n" + json + "\n```";

describe("extractJsonBlock", () => {
  it("pulls a labeled json fence", () => {
    expect(extractJsonBlock("noise\n```json\n{\"a\":1}\n```\ntail")).toBe('{"a":1}');
  });
  it("falls back to raw object", () => {
    expect(extractJsonBlock('{"a":1}')).toBe('{"a":1}');
  });
  it("returns null on no json", () => {
    expect(extractJsonBlock("just prose")).toBeNull();
  });
});

describe("nameAreas", () => {
  it("names areas and returns overview pages on a clean response", async () => {
    const agent = createFakeAgent({ respond: fence(goodJson) });
    const r = await nameAreas({ areas, survey: "s", agent });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.pages).toHaveLength(2);
      expect(r.pages.every((p) => p.type === "overview")).toBe(true);
      expect(r.pages[0].title).toBe("Page generation");
    }
    expect(agent.calls).toHaveLength(1);
  });

  it("retries when the agent returns a runbook title, then succeeds", async () => {
    const bad = JSON.stringify({
      areas: [
        { id: 0, title: "How generation works", purpose: "x" },
        { id: 1, title: "Drift detection", purpose: "y" },
      ],
    });
    const agent = createFakeAgent({ respond: [fence(bad), fence(goodJson)] });
    const r = await nameAreas({ areas, survey: "s", agent });
    expect(r.ok).toBe(true);
    expect(agent.calls).toHaveLength(2);
    // The retry prompt must carry the prior complaint.
    expect(agent.calls[1].prompt).toContain("previous attempt");
  });

  it("fails after maxAttempts on persistently bad JSON", async () => {
    const agent = createFakeAgent({ respond: "not json at all" });
    const r = await nameAreas({ areas, survey: "s", agent, maxAttempts: 2 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/after 2 attempts/);
    expect(agent.calls).toHaveLength(2);
  });

  it("surfaces a non-zero agent exit immediately", async () => {
    const agent = createFakeAgent({ respond: { stdout: "", code: 1, stderr: "boom" } });
    const r = await nameAreas({ areas, survey: "s", agent });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/exited with code 1: boom/);
    expect(agent.calls).toHaveLength(1);
  });
});
