import type { ReactNode } from "react";

type Props = {
  name: string;
  description?: string;
  children: ReactNode;
};

/** A named data-contract frame whose body is normally a GFM field table. */
export function DataShape({ name, description, children }: Props) {
  return (
    <section className="my-6 overflow-hidden rounded-lg border border-cyan-200 bg-cyan-50/40 dark:border-cyan-900 dark:bg-cyan-950/20">
      <header className="border-b border-cyan-200 px-4 py-3 dark:border-cyan-900">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-cyan-700 dark:text-cyan-300">
          Data shape
        </p>
        <h3 className="mt-0.5 font-mono text-base font-semibold tracking-tight text-foreground">
          {name}
        </h3>
        {description ? (
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
      </header>
      <div className="overflow-x-auto px-4 py-2 [&_table]:my-0 [&_table]:min-w-[36rem]">
        {children}
      </div>
    </section>
  );
}
