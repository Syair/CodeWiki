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
import type { StateChartModel } from "./state-chart";
import {
  READABLE_COMPONENT_NAMES,
  validateComponentProps,
} from "./component-vocabulary";
import { compilePageWithComponents } from "./compile-core";
import { validateComponents } from "./validate";

type CapturedMermaid = {
  chart: unknown;
  title: unknown;
};

type PageRenderabilityCheck =
  | {
      ok: true;
      frontmatter: Frontmatter;
      mermaidCharts: number;
      /**
       * The State charts the Page holds, as the compile's gate read them from
       * the MDX tree. A write rule about a chart is decided from this, never
       * from a scan of the body's text.
       */
      stateCharts: readonly StateChartModel[];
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
    READABLE_COMPONENT_NAMES.map((name) => [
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
// Keep the private realm alive for DOMPurify's closure. It is deliberately not
// installed on globalThis: Mermaid's parser must not perturb unrelated server
// work while its cold import is awaiting.
type MermaidDomAdapter = {
  window: Window & typeof globalThis;
};
let mermaidAdapter: Promise<MermaidDomAdapter> | null = null;
let mermaidInitGateForTests: (() => void | Promise<void>) | null = null;

/** Test-only cold-init gate and reset seam. */
export function _setMermaidInitGateForTests(
  gate: (() => void | Promise<void>) | null,
): void {
  mermaidInitGateForTests = gate;
}

export function _resetMermaidParserForTests(): void {
  mermaidParser = null;
}

function loadMermaidAdapter(): Promise<MermaidDomAdapter> {
  if (mermaidAdapter) return mermaidAdapter;
  const initialization = (async () => {
    const { JSDOM } = await import("jsdom");
    const { default: DOMPurify } = await import("dompurify");
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    const privatePurify = DOMPurify(dom.window);
    // Mermaid imports this same singleton and uses only these two methods in
    // its parser/configuration path. Bind the closures, never global DOM APIs.
    const sharedPurify = DOMPurify as unknown as {
      sanitize?: typeof privatePurify.sanitize;
      addHook?: typeof privatePurify.addHook;
    };
    sharedPurify.sanitize = privatePurify.sanitize;
    sharedPurify.addHook = privatePurify.addHook;
    return { window: dom.window };
  })();
  const guarded = initialization.catch((error) => {
    if (mermaidAdapter === guarded) mermaidAdapter = null;
    throw error;
  });
  mermaidAdapter = guarded;
  return guarded;
}

/**
 * Mermaid's grammar performs label sanitization while parsing. In plain Node,
 * DOMPurify's shared export is an unbound factory, so Mermaid's import-time
 * hooks otherwise fail with `DOMPurify.addHook is not a function`. Bind only
 * the methods Mermaid uses to a private JSDOM Window before importing Mermaid;
 * no `window`/`document` property is ever installed on this realm's globalThis.
 * Initialization is promise-cached so concurrent Page validation cannot race
 * the adapter, and a rejected initialization evicts only its own promise so a
 * later call can retry.
 */
function loadMermaidParser(): Promise<MermaidParser> {
  if (mermaidParser) return mermaidParser;
  const initialization = (async () => {
    // The adapter has its own promise cache. Mermaid may have been imported
    // before a later initialize() failure, in which case retrying the parser
    // must retain the same DOMPurify instance that received Mermaid's hooks.
    await loadMermaidAdapter();
    await mermaidInitGateForTests?.();
    const mermaid = (await import("mermaid")).default;
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
    return mermaid;
  })();
  const guarded = initialization.catch((error) => {
    if (mermaidParser === guarded) mermaidParser = null;
    throw error;
  });
  mermaidParser = guarded;
  return guarded;
}

// Mermaid has mutable module-level configuration and diagram databases. Keep
// parse calls ordered even when generation validates several Pages in parallel.
let parseTail: Promise<void> = Promise.resolve();

function parseMermaid(chart: string): Promise<void> {
  // Start initialization before joining the parse queue. This lets concurrent
  // validations share one cold parser promise while still serializing the
  // mutable Mermaid.parse calls themselves.
  const parser = loadMermaidParser();
  const run = parseTail.then(async () => {
    const mermaid = await parser;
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
        stateCharts: compiled.stateCharts,
      };
}
