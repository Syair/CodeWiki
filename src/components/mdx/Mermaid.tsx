"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import styles from "./Mermaid.module.css";

let mermaidLoaded: Promise<typeof import("mermaid").default> | null = null;

function loadMermaid() {
  if (!mermaidLoaded) {
    mermaidLoaded = import("mermaid").then((m) => m.default);
  }
  return mermaidLoaded;
}

/**
 * Curated, colored palettes so node types read at a glance — the built-in
 * `neutral` theme is grayscale, which makes dense graphs hard to parse. We use
 * the `base` theme and drive it with themeVariables so light/dark both stay
 * on-brand and legible.
 */
const PALETTES = {
  light: {
    darkMode: false,
    background: "transparent",
    primaryColor: "#eef2ff",
    primaryBorderColor: "#6366f1",
    primaryTextColor: "#1e1b4b",
    lineColor: "#64748b",
    secondaryColor: "#ecfeff",
    secondaryBorderColor: "#0891b2",
    tertiaryColor: "#fef3c7",
    tertiaryBorderColor: "#d97706",
  },
  dark: {
    darkMode: true,
    background: "transparent",
    primaryColor: "#312e81",
    primaryBorderColor: "#818cf8",
    primaryTextColor: "#e0e7ff",
    lineColor: "#94a3b8",
    secondaryColor: "#164e63",
    secondaryBorderColor: "#22d3ee",
    tertiaryColor: "#78350f",
    tertiaryBorderColor: "#fbbf24",
  },
} as const;

function prefersDark() {
  if (typeof document === "undefined") return false;
  return document.documentElement.classList.contains("dark");
}

const MIN_SCALE = 0.05;
const MAX_SCALE = 6;
const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

type DiagramSize = { width: number; height: number };
type FitViewport = { width: number; maxHeight: number; minHeight?: number };

export function fitDiagramToViewport(
  diagram: DiagramSize,
  viewport: FitViewport,
) {
  const minHeight = viewport.minHeight ?? 160;
  const scale = clampScale(
    Math.min(
      1,
      viewport.width / diagram.width,
      viewport.maxHeight / diagram.height,
    ),
  );
  const fittedWidth = diagram.width * scale;
  const fittedHeight = diagram.height * scale;
  const height = Math.min(
    viewport.maxHeight,
    Math.max(minHeight, Math.ceil(fittedHeight)),
  );
  return {
    scale,
    x: (viewport.width - fittedWidth) / 2,
    y: (height - fittedHeight) / 2,
    height,
  };
}

type MermaidProps = {
  chart?: unknown;
  title?: string;
  caption?: string;
};

export function Mermaid({ chart, title, caption }: MermaidProps) {
  const rawId = useId();
  const renderId = "mermaid-" + rawId.replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [isDark, setIsDark] = useState(prefersDark);

  // Sometimes the agent emits `<Mermaid chart="..." />` with literal newlines
  // inside the JSX string attribute, which MDX hands us as a non-string (or
  // skips entirely). Coerce defensively so a malformed prop produces a clean
  // diagnostic instead of a runtime crash deep inside mermaid.
  const chartString = typeof chart === "string" ? chart.trim() : "";
  const propError = chartString
    ? null
    : "Empty or non-string `chart` prop. Pass the diagram as a JSX expression with a template literal: chart={`sequenceDiagram\\n  ...`}.";

  // Track the app's dark mode (toggled via the `.dark` class on <html>) so the
  // diagram re-renders with the matching palette. Initial value is read lazily
  // in useState above; here we just subscribe to later toggles.
  useEffect(() => {
    const observer = new MutationObserver(() => setIsDark(prefersDark()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!chartString) return;
    let cancelled = false;
    loadMermaid()
      .then((mermaid) => {
        // Re-initialize per render so the theme reflects the current color mode.
        mermaid.initialize({
          startOnLoad: false,
          theme: "base",
          securityLevel: "strict",
          fontFamily: "var(--font-geist-sans, system-ui)",
          themeVariables: isDark ? PALETTES.dark : PALETTES.light,
        });
        return mermaid.render(renderId, chartString);
      })
      .then(({ svg }) => {
        if (!cancelled) setSvg(svg);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e?.message ?? e));
      });
    return () => {
      cancelled = true;
    };
  }, [chartString, renderId, isDark]);

  const shownError = propError ?? error;
  if (shownError) {
    return (
      <DiagramFigure title={title} caption={caption}>
        <pre className="overflow-x-auto rounded-md bg-red-50 p-3 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
          Mermaid error: {shownError}
        </pre>
      </DiagramFigure>
    );
  }
  if (!svg) {
    return (
      <DiagramFigure title={title} caption={caption}>
        <div className="flex h-32 items-center justify-center rounded-md bg-muted/40 text-xs text-muted-foreground">
          Rendering diagram…
        </div>
      </DiagramFigure>
    );
  }
  return (
    <DiagramFigure title={title} caption={caption}>
      <DiagramViewport svg={svg} />
    </DiagramFigure>
  );
}

function DiagramFigure({
  title,
  caption,
  children,
}: {
  title?: string;
  caption?: string;
  children: React.ReactNode;
}) {
  return (
    <figure className="my-6">
      {title ? (
        <p className="mb-2 text-sm font-semibold tracking-tight text-foreground">
          {title}
        </p>
      ) : null}
      {children}
      {caption ? (
        <figcaption className="mt-2 text-center text-xs leading-relaxed text-muted-foreground">
          {caption}
        </figcaption>
      ) : null}
    </figure>
  );
}

/**
 * A pan/zoom viewport for a rendered mermaid SVG. The diagram is capped to a
 * fraction of the viewport height so a large graph doesn't dominate the page;
 * the reader zooms with the wheel or the control buttons and drags to pan.
 */
function DiagramViewport({ svg }: { svg: string }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState({ scale: 1, x: 0, y: 0 });
  const [diagramSize, setDiagramSize] = useState<DiagramSize>({
    width: 0,
    height: 0,
  });
  const [viewportHeight, setViewportHeight] = useState(320);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const panState = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  // Mermaid emits responsive SVGs whose CSS box may already be shrunken. Read
  // the intrinsic viewBox instead so 100% means one SVG unit per CSS pixel,
  // then size the inline viewport to the fitted content rather than a fixed
  // tall canvas.
  const fit = useCallback(() => {
    const wrap = wrapRef.current;
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!wrap || !viewport || !content) return;
    const svgEl = content.querySelector("svg");
    if (!svgEl) return;

    const viewBox = svgEl.viewBox.baseVal;
    const rawW = viewBox.width;
    const rawH = viewBox.height;
    if (!rawW || !rawH) return;

    const fullscreen = document.fullscreenElement === wrap;
    const maxHeight = fullscreen
      ? window.innerHeight
      : Math.min(window.innerHeight * 0.7, 640);
    const next = fitDiagramToViewport(
      { width: rawW, height: rawH },
      {
        width: viewport.clientWidth,
        maxHeight,
        minHeight: fullscreen ? maxHeight : 160,
      },
    );

    setDiagramSize({ width: rawW, height: rawH });
    setViewportHeight(next.height);
    setTransform({ scale: next.scale, x: next.x, y: next.y });
  }, []);

  // Fit whenever the SVG content changes (new diagram / theme swap) and after
  // entering or leaving fullscreen.
  useLayoutEffect(() => {
    const raf = requestAnimationFrame(fit);
    return () => cancelAnimationFrame(raf);
  }, [svg, isFullscreen, fit]);

  // The reader columns change width across breakpoints and sidebar layouts.
  // Refit only when width changes; height changes are produced by fit itself.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let width = viewport.clientWidth;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      const nextWidth = viewport.clientWidth;
      if (Math.abs(nextWidth - width) < 0.5) return;
      width = nextWidth;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fit);
    });
    observer.observe(viewport);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [fit]);

  const zoomAround = useCallback(
    (factor: number, cx: number, cy: number) => {
      setTransform((t) => {
        const scale = clampScale(t.scale * factor);
        const ratio = scale / t.scale;
        return {
          scale,
          x: cx - (cx - t.x) * ratio,
          y: cy - (cy - t.y) * ratio,
        };
      });
    },
    [],
  );

  const zoomAtCenter = useCallback(
    (factor: number) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      zoomAround(factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
    },
    [zoomAround],
  );

  const showActualSize = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const cx = viewport.clientWidth / 2;
    const cy = viewport.clientHeight / 2;
    setTransform((current) => {
      const ratio = 1 / current.scale;
      return {
        scale: 1,
        x: cx - (cx - current.x) * ratio,
        y: cy - (cy - current.y) * ratio,
      };
    });
  }, []);

  // Wheel zoom toward the cursor. Attached as a non-passive listener so we can
  // preventDefault and keep the page from scrolling while zooming the diagram.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = viewport.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAround(factor, e.clientX - rect.left, e.clientY - rect.top);
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [zoomAround]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.setPointerCapture(e.pointerId);
    panState.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: transform.x,
      originY: transform.y,
    };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const pan = panState.current;
    if (!pan || pan.pointerId !== e.pointerId) return;
    setTransform((t) => ({
      ...t,
      x: pan.originX + (e.clientX - pan.startX),
      y: pan.originY + (e.clientY - pan.startY),
    }));
  };

  const endPan = (e: React.PointerEvent) => {
    if (panState.current?.pointerId === e.pointerId) panState.current = null;
  };

  const toggleFullscreen = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen().catch(() => {});
    }
  }, []);

  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  return (
    <div
      ref={wrapRef}
      className="group relative overflow-hidden rounded-md border border-border bg-background"
    >
      <div
        ref={viewportRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        className="relative w-full touch-none cursor-grab overflow-hidden active:cursor-grabbing"
        style={{ height: isFullscreen ? "100vh" : viewportHeight }}
      >
        <div
          ref={contentRef}
          className="absolute left-0 top-0 origin-top-left [&_svg]:block [&_svg]:h-full [&_svg]:w-full [&_svg]:max-w-none"
          style={{
            width: diagramSize.width || undefined,
            height: diagramSize.height || undefined,
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>

      <div
        role="toolbar"
        aria-label="Diagram controls"
        className={`${styles.controls} absolute right-2 top-2 flex items-center gap-1 rounded-md border border-border bg-background/90 p-1 shadow-sm backdrop-blur supports-[backdrop-filter]:bg-background/70`}
      >
        <ControlButton label="Zoom out" onClick={() => zoomAtCenter(1 / 1.25)}>
          −
        </ControlButton>
        <button
          type="button"
          onClick={showActualSize}
          aria-label="Show actual size (100%)"
          title="Show actual size (100%)"
          className="w-10 rounded text-center text-xs tabular-nums text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {Math.round(transform.scale * 100)}%
        </button>
        <ControlButton label="Zoom in" onClick={() => zoomAtCenter(1.25)}>
          +
        </ControlButton>
        <ControlButton label="Fit to content" onClick={fit}>
          ⤢
        </ControlButton>
        <ControlButton label="Fullscreen" onClick={toggleFullscreen}>
          {isFullscreen ? "✕" : "⛶"}
        </ControlButton>
      </div>

      <div className="pointer-events-none absolute bottom-2 left-2 rounded bg-background/70 px-2 py-0.5 text-[10px] text-muted-foreground opacity-0 backdrop-blur transition-opacity group-hover:opacity-100">
        Scroll to zoom · drag to pan
      </div>
    </div>
  );
}

function ControlButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex h-7 w-7 items-center justify-center rounded text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {children}
    </button>
  );
}
