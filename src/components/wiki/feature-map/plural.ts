/** A count with its noun: "1 Feature", "3 Features". */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
