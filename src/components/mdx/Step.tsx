"use client";

import type { ReactNode } from "react";

export function StepList({ children }: { children: ReactNode }) {
  return <ol className="my-6 flex flex-col gap-8">{children}</ol>;
}

export function Step({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-4">
      <div className="flex shrink-0 flex-col items-center">
        <div className="flex size-8 items-center justify-center rounded-full bg-primary text-sm font-bold text-primary-foreground">
          {number}
        </div>
        <div className="mt-2 w-px flex-1 bg-border" />
      </div>
      <div className="min-w-0 flex-1 pb-2">
        <h3 className="text-base font-semibold tracking-tight">{title}</h3>
        <div className="mt-2 text-sm leading-relaxed text-foreground/90 [&>p]:m-0 [&>p+p]:mt-3">
          {children}
        </div>
      </div>
    </li>
  );
}
