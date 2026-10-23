import { describe, expect, it } from "vitest";
import {
  _resetMermaidParserForTests,
  _setMermaidInitGateForTests,
  checkPageRenderability,
} from "./renderability";

function page(body: string): string {
  return `---\ntitle: Test page\ntype: module\ngenerated_at_sha: abc123\n---\n\n${body}`;
}

describe("checkPageRenderability", () => {
  it("accepts pages without diagrams and returns parsed frontmatter", async () => {
    const result = await checkPageRenderability(page("Complete prose."));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.frontmatter.title).toBe("Test page");
      expect(result.mermaidCharts).toBe(0);
    }
  });

  it("parses Mermaid with the same grammar used by the reader", async () => {
    const result = await checkPageRenderability(
      page(`
<Mermaid title="Request path" chart={\`flowchart LR
  Browser["Browser"] --> Server["Server"]\`} />
`),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mermaidCharts).toBe(1);
  });

  it("finds Mermaid nested inside another MDX component", async () => {
    const result = await checkPageRenderability(
      page(`
<Note type="info">
  <Mermaid chart={\`sequenceDiagram
    participant A
    participant B
    A->>B: valid\`} />
</Note>
`),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mermaidCharts).toBe(1);
  });

  it("reports the titled diagram and Mermaid line for invalid syntax", async () => {
    const result = await checkPageRenderability(
      page(`
<Mermaid title="Broken removal" chart={\`sequenceDiagram
  participant Store
  participant Disk
  participant API
  participant UI
  Store->>Disk: delete provider; remove file if empty
  API-->>UI: removed\`} />
`),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toContain('Mermaid "Broken removal"');
      expect(result.errors.join("\n")).toMatch(/Parse error on line 6/i);
    }
  });

  it("validates every diagram and identifies an untitled failure by index", async () => {
    const result = await checkPageRenderability(
      page(`
<Mermaid chart={\`flowchart LR
  A --> B\`} />

<Mermaid chart={\`flowchart LR
  A -- broken\`} />
`),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain("Mermaid diagram #2");
  });

  it("rejects empty and non-string chart props before Mermaid is called", async () => {
    for (const body of ["<Mermaid />", "<Mermaid chart={42} />"]) {
      const result = await checkPageRenderability(page(body));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.join("\n")).toContain(
          "Empty or non-string `chart` prop",
        );
      }
    }
  });

  it("rejects a Citation without its required path before reader render", async () => {
    const result = await checkPageRenderability(page('<Citation symbol="login" />'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toContain(
        '<Citation>: missing required "path" attribute',
      );
    }
  });

  it("rejects empty or non-string Citation paths", async () => {
    for (const body of ['<Citation path="" />', "<Citation path={42} />"]) {
      const result = await checkPageRenderability(page(body));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain('"path"');
    }
  });

  it("enforces required props across the vocabulary", async () => {
    const result = await checkPageRenderability(
      page('<CodeEmbed symbol="login">source</CodeEmbed>'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toContain(
        '<CodeEmbed>: missing required "path" attribute',
      );
    }
  });

  it("keeps JSDOM globals unchanged at every observable cold-init await", async () => {
    _resetMermaidParserForTests();
    const beforeWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const beforeDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    _setMermaidInitGateForTests(() => {
      entered();
      return paused;
    });

    const pending = checkPageRenderability(
      page('<Mermaid chart={`flowchart LR\n  A --> B`} />'),
    );
    try {
      await enteredPromise;
      expect(Object.getOwnPropertyDescriptor(globalThis, "window")).toEqual(beforeWindow);
      expect(Object.getOwnPropertyDescriptor(globalThis, "document")).toEqual(beforeDocument);
      release();
      await expect(pending).resolves.toMatchObject({ ok: true, mermaidCharts: 1 });
    } finally {
      release();
      _setMermaidInitGateForTests(null);
      _resetMermaidParserForTests();
    }
  });

  it("deduplicates concurrent cold parser initialization", async () => {
    _resetMermaidParserForTests();
    let calls = 0;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    _setMermaidInitGateForTests(() => {
      calls += 1;
      entered();
      return paused;
    });

    const first = checkPageRenderability(page('<Mermaid chart={`flowchart LR\n  A --> B`} />'));
    const second = checkPageRenderability(page('<Mermaid chart={`flowchart LR\n  B --> C`} />'));
    try {
      await enteredPromise;
      expect(calls).toBe(1);
      release();
      await expect(Promise.all([first, second])).resolves.toEqual([
        expect.objectContaining({ ok: true, mermaidCharts: 1 }),
        expect.objectContaining({ ok: true, mermaidCharts: 1 }),
      ]);
    } finally {
      release();
      _setMermaidInitGateForTests(null);
      _resetMermaidParserForTests();
    }
  });

  it("evicts a failed cold initialization so the next parse retries", async () => {
    _resetMermaidParserForTests();
    let calls = 0;
    _setMermaidInitGateForTests(() => {
      calls += 1;
      if (calls === 1) throw new Error("cold parser failure");
    });

    try {
      const first = await checkPageRenderability(
        page('<Mermaid chart={`flowchart LR\n  A --> B`} />'),
      );
      expect(first.ok).toBe(false);
      if (!first.ok) expect(first.errors.join("\n")).toContain("cold parser failure");

      _setMermaidInitGateForTests(null);
      const second = await checkPageRenderability(
        page('<Mermaid chart={`flowchart LR\n  A --> B`} />'),
      );
      expect(second).toMatchObject({ ok: true, mermaidCharts: 1 });
      expect(calls).toBe(1);
    } finally {
      _setMermaidInitGateForTests(null);
      _resetMermaidParserForTests();
    }
  });
});
