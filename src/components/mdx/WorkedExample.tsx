import type { ReactNode } from "react";

type Props = {
  title: string;
  takeaway?: string;
  children: ReactNode;
};

/** A concrete input-to-output walkthrough rendered from ordinary Markdown. */
export function WorkedExample({ title, takeaway, children }: Props) {
  return (
    <section className="my-6 overflow-hidden rounded-lg border border-emerald-200 bg-emerald-50/50 dark:border-emerald-900 dark:bg-emerald-950/20">
      <header className="border-b border-emerald-200 px-4 py-3 dark:border-emerald-900">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">
          Worked example
        </p>
        <h3 className="mt-0.5 text-base font-semibold tracking-tight text-foreground">
          {title}
        </h3>
      </header>
      <div className="px-4 py-3 text-sm leading-relaxed text-foreground/90 [&>ol]:my-3 [&>p]:my-3 [&>ul]:my-3">
        {children}
      </div>
      {takeaway ? (
        <footer className="border-t border-emerald-200 bg-emerald-100/40 px-4 py-3 text-sm text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950/35 dark:text-emerald-100">
          <span className="font-semibold">Takeaway:</span> {takeaway}
        </footer>
      ) : null}
    </section>
  );
}
