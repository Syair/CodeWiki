import type { LinkRepair } from "@/lib/wiki/feature-map/link-states";

export const BADGE =
  "shrink-0 rounded border border-border px-1.5 py-px text-[11px] font-medium text-muted-foreground";
export const REPAIR_BADGE =
  "shrink-0 rounded border border-amber-300 bg-amber-50 px-1.5 py-px text-[11px] font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100";

const count = (n: number) => (n > 1 ? ` (${n})` : "");

/**
 * A Feature's links that lead nowhere now, on its card and its list row, in
 * the words its own level uses for each: Needs repair where a successor can
 * take the link, Missing where nothing can. Nothing when every link leads
 * somewhere.
 */
export function LinkRepairMarks({ repair }: { repair: LinkRepair }) {
  const { needsRepair, missing } = repair;
  if (needsRepair === 0 && missing === 0) return null;
  const links = (n: number) => (n === 1 ? "link" : "links");
  return (
    <>
      {needsRepair > 0 && (
        <span
          data-link-repair-mark="needs-repair"
          title={`${needsRepair} Page or State chart ${links(needsRepair)} to bind to a successor. Open the Feature to repair.`}
          className={REPAIR_BADGE}
        >
          Needs repair{count(needsRepair)}
        </span>
      )}
      {missing > 0 && (
        <span
          data-link-repair-mark="missing"
          title={`${missing} Page or State chart ${links(missing)} that ${missing === 1 ? "leads" : "lead"} nowhere now.`}
          className={BADGE}
        >
          Missing{count(missing)}
        </span>
      )}
    </>
  );
}
