"use client";

import {
  Children,
  isValidElement,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

export type Annotation = {
  /** Percentage (0-100) of image width */
  x: number;
  /** Percentage (0-100) of image height */
  y: number;
  /** Optional box width as % */
  w?: number;
  /** Optional box height as % */
  h?: number;
  /** Numbered marker label (e.g. "1", "2", "A") */
  marker: string;
  /** Hover/click explanation */
  label: string;
};

/** Marker child component. Read directly by <Screenshot>, never rendered. */
export function ScreenshotAnnotation(props: Annotation): null {
  void props;
  return null;
}

type Props = {
  src: string;
  alt: string;
  caption?: string;
  /**
   * Intrinsic pixel size of the image. Supply both, and the browser reserves the
   * right box before a single byte of the image arrives — without them the
   * `<img>` occupies zero height until it loads, and everything below it jumps
   * down when it does. On a long page that is the reader losing their place
   * mid-sentence.
   */
  width?: number;
  height?: number;
  /**
   * Fallback when the pixel size isn't known but the shape is (`"16 / 10"`).
   * Reserves the same space; the image is letterboxed rather than stretched if
   * the ratio turns out to be wrong, because a distorted screenshot of a UI is
   * worse than empty margin.
   */
  aspectRatio?: string;
  /** Array form — prefer <ScreenshotAnnotation> children in MDX. */
  annotations?: Annotation[];
  children?: ReactNode;
};

export function Screenshot({
  src,
  alt,
  caption,
  width,
  height,
  aspectRatio,
  annotations,
  children,
}: Props) {
  const [active, setActive] = useState<number | null>(null);

  const fromChildren = Children.toArray(children)
    .filter(
      (c): c is ReactElement<Annotation> =>
        isValidElement(c) && c.type === ScreenshotAnnotation,
    )
    .map((c) => c.props);

  const all: Annotation[] = annotations ?? fromChildren;

  // Width and height attributes are enough on their own: the browser derives an
  // aspect ratio from them and, with `h-auto w-full`, reserves the scaled box.
  // A declared `aspectRatio` does the same job without pixel values, but has to
  // be paired with `object-contain` — nothing corrects it against the real image
  // once that loads, so a wrong ratio would otherwise stretch the screenshot.
  const sized = width !== undefined && height !== undefined;
  const reserved = sized || aspectRatio !== undefined;

  return (
    <figure className="my-6">
      <div className="relative overflow-hidden rounded-lg border border-border bg-muted/30 shadow-sm">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          width={width}
          height={height}
          style={!sized && aspectRatio !== undefined ? { aspectRatio } : undefined}
          // Deferring the load only helps if the space is already reserved;
          // lazy-loading an unsized image makes the reflow later, not smaller.
          loading={reserved ? "lazy" : undefined}
          decoding="async"
          className={`block h-auto w-full ${
            !sized && aspectRatio !== undefined ? "object-contain" : ""
          }`}
        />
        {all.map((a, i) => (
          <div
            key={i}
            className="absolute"
            style={{
              left: `${a.x}%`,
              top: `${a.y}%`,
              width: a.w !== undefined ? `${a.w}%` : undefined,
              height: a.h !== undefined ? `${a.h}%` : undefined,
            }}
          >
            {a.w !== undefined && a.h !== undefined ? (
              <div className="size-full rounded-md border-2 border-amber-500 bg-amber-400/15 shadow-[0_0_0_4px_rgba(245,158,11,0.15)]" />
            ) : null}
            <button
              onMouseEnter={() => setActive(i)}
              onMouseLeave={() => setActive((v) => (v === i ? null : v))}
              onClick={() => setActive(active === i ? null : i)}
              className="absolute -left-3 -top-3 inline-flex size-7 cursor-pointer items-center justify-center rounded-full border-2 border-white bg-amber-500 text-xs font-bold text-white shadow-lg ring-1 ring-amber-700/20 transition-transform hover:scale-110"
              aria-label={a.label}
            >
              {a.marker}
            </button>
            {active === i && (
              <div className="absolute left-6 top-6 z-10 w-56 rounded-md border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-xl">
                <p className="font-medium text-amber-700 dark:text-amber-300">
                  {a.marker}
                </p>
                <p className="mt-1 leading-snug">{a.label}</p>
              </div>
            )}
          </div>
        ))}
      </div>
      {caption && (
        <figcaption className="mt-2 text-center text-xs text-muted-foreground">
          {caption}
        </figcaption>
      )}
    </figure>
  );
}
