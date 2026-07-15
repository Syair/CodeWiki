type Props = {
  purpose: string;
  inputs?: string;
  outputs?: string;
  guarantees?: string;
  boundary?: string;
};

/** A compact orientation block for substantial Flow and Overview pages. */
export function AtAGlance({
  purpose,
  inputs,
  outputs,
  guarantees,
  boundary,
}: Props) {
  const items = [
    ["Purpose", purpose],
    ["Inputs", inputs],
    ["Outputs", outputs],
    ["Guarantees", guarantees],
    ["Boundary", boundary],
  ].filter((item): item is [string, string] => Boolean(item[1]?.trim()));

  return (
    <section
      aria-label="At a glance"
      className="my-6 overflow-hidden rounded-lg border border-indigo-200 bg-indigo-50/60 dark:border-indigo-900 dark:bg-indigo-950/25"
    >
      <p className="border-b border-indigo-200 px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-indigo-700 dark:border-indigo-900 dark:text-indigo-300">
        At a glance
      </p>
      <dl className="grid gap-px bg-indigo-200 sm:grid-cols-2 dark:bg-indigo-900">
        {items.map(([label, value], index) => (
          <div
            key={label}
            className={`bg-background/95 px-4 py-3 dark:bg-background/80 ${
              items.length % 2 === 1 && index === items.length - 1
                ? "sm:col-span-2"
                : ""
            }`}
          >
            <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {label}
            </dt>
            <dd className="mt-1 text-sm leading-relaxed text-foreground/90">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
