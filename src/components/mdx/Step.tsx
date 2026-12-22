"use client";

import type { MdxProps } from "./props";

export function StepList({ children }: MdxProps<"StepList">) {
  return <ol className="my-6 flex flex-col gap-8">{children}</ol>;
}

export function Step({ number, title, children }: MdxProps<"Step">) {
  return (
    <li className="flex gap-4">
      <div className="flex shrink-0 flex-col items-center">
        <div className="flex size-8 items-center justify-center rounded-full bg-primary/12 text-sm font-semibold tabular-nums text-primary">
          {number}
        </div>
        <div className="mt-2 w-px flex-1 bg-border" />
      </div>
      <div className="min-w-0 flex-1 pb-2">
        <h3 className="m-0 pt-1 text-base font-semibold tracking-tight">{title}</h3>
        <div className="mt-2 text-sm leading-relaxed text-foreground/90 [&>p]:m-0 [&>p+p]:mt-3">
          {children}
        </div>
      </div>
    </li>
  );
}
