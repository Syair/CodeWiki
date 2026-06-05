"use client";

import { useEffect, useId, useState } from "react";

let mermaidLoaded: Promise<typeof import("mermaid").default> | null = null;

function loadMermaid() {
  if (!mermaidLoaded) {
    mermaidLoaded = import("mermaid").then((m) => {
      const mermaid = m.default;
      mermaid.initialize({
        startOnLoad: false,
        theme: "neutral",
        securityLevel: "strict",
        fontFamily: "var(--font-geist-sans, system-ui)",
      });
      return mermaid;
    });
  }
  return mermaidLoaded;
}

export function Mermaid({ chart }: { chart?: unknown }) {
  const rawId = useId();
  const renderId = "mermaid-" + rawId.replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  // Sometimes the agent emits `<Mermaid chart="..." />` with literal newlines
  // inside the JSX string attribute, which MDX hands us as a non-string (or
  // skips entirely). Coerce defensively so a malformed prop produces a clean
  // diagnostic instead of a runtime crash deep inside mermaid.
  const chartString = typeof chart === "string" ? chart.trim() : "";
  const propError = chartString
    ? null
    : "Empty or non-string `chart` prop. Pass the diagram as a JSX expression with a template literal: chart={`sequenceDiagram\\n  ...`}.";

  useEffect(() => {
    if (!chartString) return;
    let cancelled = false;
    loadMermaid()
      .then((mermaid) => mermaid.render(renderId, chartString))
      .then(({ svg }) => {
        if (!cancelled) setSvg(svg);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e?.message ?? e));
      });
    return () => {
      cancelled = true;
    };
  }, [chartString, renderId]);

  const shownError = propError ?? error;
  if (shownError) {
    return (
      <pre className="my-4 overflow-x-auto rounded-md bg-red-50 p-3 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
        Mermaid error: {shownError}
      </pre>
    );
  }
  if (!svg) {
    return (
      <div className="my-6 flex h-32 items-center justify-center rounded-md bg-muted/40 text-xs text-muted-foreground">
        Rendering diagram…
      </div>
    );
  }
  return (
    <div
      className="my-6 flex justify-center [&_svg]:max-w-full"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
