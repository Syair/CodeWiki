/**
 * Renderability is the shared acceptance seam for a complete Page artifact.
 * It validates the locked component vocabulary, compiles MDX/frontmatter,
 * materializes component props through lightweight adapters, and parses every
 * Mermaid chart with the same Mermaid package the reader uses.
 *
 * The real Mermaid component renders in a browser effect, so MDX compilation
 * alone cannot catch diagram grammar errors. This module deliberately keeps
 * that browser-only concern behind one server-safe interface used by every
 * Page writer and by the existing-page health sweep.
 */

import {
  isValidElement,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import type { Frontmatter } from "./schema";
import {
  ALLOWED_COMPONENT_NAMES,
  validateComponentProps,
} from "./component-vocabulary";
import { compilePageWithComponents } from "./compile-core";
import { validateComponents } from "./validate";

type CapturedMermaid = {
  chart: unknown;
  title: unknown;
};

export type PageRenderabilityCheck =
  | {
      ok: true;
      frontmatter: Frontmatter;
      mermaidCharts: number;
    }
  | { ok: false; errors: string[] };

function validationComponents(charts: CapturedMermaid[]) {
  const validationComponent = (
    name: string,
    props: Record<string, unknown>,
  ): ReactNode => {
    const errors = validateComponentProps(name, props);
    if (errors.length > 0) throw new Error(errors.join("\n"));
    if (name === "Mermaid") {
      charts.push({ chart: props.chart, title: props.title });
      return null;
    }
    return props.children as ReactNode;
  };

  return Object.fromEntries(
    ALLOWED_COMPONENT_NAMES.map((name) => [
      name,
      (props: Record<string, unknown>) => validationComponent(name, props),
    ]),
  ) as Record<string, ComponentType<Record<string, unknown>>>;
}

/**
 * Execute the compiled MDX component tree without a DOM or React renderer.
 * The tree contains only the generated MDX function, host elements, fragments,
 * and the lightweight components above; none uses hooks or class lifecycle.
 * Avoiding `react-dom/server` also keeps this gate legal inside Next App Router
 * server and route module graphs.
 */
async function materializeValidationTree(node: ReactNode): Promise<void> {
  if (node == null || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    for (const child of node) await materializeValidationTree(child);
    return;
  }
  if (!isValidElement(node)) return;

  const element = node as ReactElement<Record<string, unknown>>;
  if (typeof element.type === "function") {
    const rendered = (
      element.type as (props: Record<string, unknown>) => ReactNode | Promise<ReactNode>
    )(element.props);
    await materializeValidationTree(await rendered);
    return;
  }

  await materializeValidationTree(element.props.children as ReactNode);
}

type MermaidParser = typeof import("mermaid").default;

let mermaidParser: Promise<MermaidParser> | null = null;
let mermaidWindow: (Window & typeof globalThis) | null = null;

function restoreGlobal(
  key: "window" | "document",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  else Reflect.deleteProperty(globalThis, key);
}

/**
 * Mermaid's grammar performs label sanitization while parsing. In plain Node,
 * DOMPurify initializes without a Window and valid diagrams then fail with
 * `DOMPurify.addHook is not a function`. Give the Mermaid module a private DOM
 * only while it initializes; DOMPurify retains that Window after the globals
 * are restored. Initialization is promise-cached so concurrent Page validation
 * cannot race the temporary globals.
 */
function loadMermaidParser(): Promise<MermaidParser> {
  if (mermaidParser) return mermaidParser;
  mermaidParser = (async () => {
    const hadDocument = typeof globalThis.document !== "undefined";
    if (hadDocument) {
      const mermaid = (await import("mermaid")).default;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
      return mermaid;
    }

    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    mermaidWindow = dom.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: mermaidWindow,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: dom.window.document,
      writable: true,
    });
    try {
      const mermaid = (await import("mermaid")).default;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
      return mermaid;
    } finally {
      restoreGlobal("window", previousWindow);
      restoreGlobal("document", previousDocument);
    }
  })();
  return mermaidParser;
}

// Mermaid has mutable module-level configuration and diagram databases. Keep
// parse calls ordered even when generation validates several Pages in parallel.
let parseTail: Promise<void> = Promise.resolve();

function parseMermaid(chart: string): Promise<void> {
  const run = parseTail.then(async () => {
    const mermaid = await loadMermaidParser();
    await mermaid.parse(chart);
  });
  parseTail = run.catch(() => {});
  return run;
}

function mermaidLabel(item: CapturedMermaid, index: number): string {
  return typeof item.title === "string" && item.title.trim()
    ? `Mermaid "${item.title.trim()}"`
    : `Mermaid diagram #${index + 1}`;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Provider parser messages include the useful chart-relative line and token.
  // Cap hostile/accidental output so one invalid diagram cannot flood a retry.
  return message.length > 4_000 ? `${message.slice(0, 4_000)}…` : message;
}

/**
 * Validate the exact source that a Page writer intends to accept. On success,
 * returns the parsed frontmatter so generation does not need a second compile.
 */
export async function checkPageRenderability(
  source: string,
): Promise<PageRenderabilityCheck> {
  const components = validateComponents(source);
  if (!components.ok) return components;

  const charts: CapturedMermaid[] = [];
  let compiled: Awaited<ReturnType<typeof compilePageWithComponents>>;
  try {
    compiled = await compilePageWithComponents(
      source,
      validationComponents(charts),
    );
    // Compiling creates React elements but does not invoke custom components.
    // Materializing the controlled tree executes the lightweight adapters and
    // captures the final chart props, including expression/template values.
    await materializeValidationTree(compiled.content);
  } catch (error) {
    return { ok: false, errors: [errorMessage(error)] };
  }

  const errors: string[] = [];
  for (let index = 0; index < charts.length; index++) {
    const item = charts[index];
    const label = mermaidLabel(item, index);
    if (typeof item.chart !== "string" || !item.chart.trim()) {
      errors.push(
        `${label}: Empty or non-string \`chart\` prop. Pass the diagram as a JSX expression with a template literal: chart={\`sequenceDiagram\\n  ...\`}.`,
      );
      continue;
    }
    try {
      await parseMermaid(item.chart.trim());
    } catch (error) {
      errors.push(`${label}: ${errorMessage(error)}`);
    }
  }

  return errors.length > 0
    ? { ok: false, errors }
    : {
        ok: true,
        frontmatter: compiled.frontmatter,
        mermaidCharts: charts.length,
      };
}
