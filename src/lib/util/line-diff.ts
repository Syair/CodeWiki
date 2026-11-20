/**
 * A line diff of two texts, for a person to review a change to a Page before
 * it is written. Longest common subsequence over lines: exact, and fine for
 * the size of one Page body.
 */

export type DiffLine = { kind: "same" | "added" | "removed"; text: string };

/**
 * Above this many cell comparisons the table is not built: the two texts are
 * shown as one block removed and one added, which is still a true diff.
 */
const MAX_CELLS = 4_000_000;

const linesOf = (text: string): string[] => {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // A final newline ends the last line; it does not start an empty one.
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

export function diffLines(before: string, after: string): DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);

  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const same = (text: string): DiffLine => ({ kind: "same", text });
  const middle: DiffLine[] = [];

  if (midA.length * midB.length > MAX_CELLS) {
    middle.push(...midA.map((text): DiffLine => ({ kind: "removed", text })));
    middle.push(...midB.map((text): DiffLine => ({ kind: "added", text })));
  } else {
    const width = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i * width + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        middle.push(same(midA[i]));
        i++;
        j++;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        middle.push({ kind: "removed", text: midA[i++] });
      } else {
        middle.push({ kind: "added", text: midB[j++] });
      }
    }
    while (i < midA.length) middle.push({ kind: "removed", text: midA[i++] });
    while (j < midB.length) middle.push({ kind: "added", text: midB[j++] });
  }

  return [...a.slice(0, head).map(same), ...middle, ...a.slice(a.length - tail).map(same)];
}

/** A run of the diff as it is shown: changed lines with context, or lines left out. */
export type DiffHunk = { kind: "lines"; lines: DiffLine[] } | { kind: "skipped"; count: number };

/** The diff with every run of unchanged lines longer than `2 * context` cut to its edges. */
export function diffHunks(lines: readonly DiffLine[], context = 3): DiffHunk[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, index - context); k <= Math.min(lines.length - 1, index + context); k++) keep[k] = true;
  });
  const hunks: DiffHunk[] = [];
  let index = 0;
  while (index < lines.length) {
    const start = index;
    const kept = keep[index];
    while (index < lines.length && keep[index] === kept) index++;
    hunks.push(kept ? { kind: "lines", lines: lines.slice(start, index) } : { kind: "skipped", count: index - start });
  }
  return hunks;
}
