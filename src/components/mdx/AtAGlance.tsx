import type { MdxProps } from "./props";

type Props = MdxProps<"AtAGlance">;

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
      className="my-6 overflow-hidden rounded-xl border border-primary/25 bg-card shadow-xs"
    >
      <p className="m-0 border-b border-primary/25 bg-primary/5 px-4 py-2 text-[11px] font-semibold uppercase leading-4 tracking-wider text-primary">
        At a glance
      </p>
      <dl className="grid gap-px bg-primary/15 sm:grid-cols-2">
        {items.map(([label, value], index) => (
          <div
            key={label}
            className={`bg-card px-4 py-3 ${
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
