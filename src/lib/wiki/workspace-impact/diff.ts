import { OperationError } from "@/lib/outcome";
import { isImpactPath, MAX_IMPACT_DIFF_BYTES, type ImpactChange } from "./schema";
import { compareText } from "./snapshot";

const malformed = (): never => { throw new OperationError("bad-request", "Expected a well-formed Git unified diff with safe, repository-relative paths."); };

function gitPath(token: string): string {
  if (!token.startsWith('"')) return token;
  if (!token.endsWith('"')) return malformed();
  const pieces: Buffer[] = [];
  const inner = token.slice(1, -1);
  for (let offset = 0; offset < inner.length;) {
    const match = /^(?:([^\\"]+)|\\([0-7]{3}|[\\"]))/u.exec(inner.slice(offset));
    if (!match) return malformed();
    if (match[1]) pieces.push(Buffer.from(match[1]));
    else if (/^\d/.test(match[2])) {
      const byte = Number.parseInt(match[2], 8);
      if (byte > 255) return malformed();
      pieces.push(Buffer.from([byte]));
    } else pieces.push(Buffer.from(match[2]));
    offset += match[0].length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(pieces));
  } catch {
    return malformed();
  }
}

function pathOf(token: string, prefix = ""): string {
  const path = gitPath(token);
  if (!path.startsWith(prefix) || !isImpactPath(path.slice(prefix.length))) return malformed();
  return path.slice(prefix.length);
}

function marker(line: string, side: "a/" | "b/"): string | null {
  const name = line.slice(4).replace(/\t$/, "");
  return name === "/dev/null" ? null : pathOf(name, side);
}

function section(header: string, lines: readonly string[]): ImpactChange {
  let before: string | null | undefined;
  let after: string | null | undefined;
  let moveFrom: string | undefined;
  let moveTo: string | undefined;
  let move: "renamed" | "copied" | undefined;
  let oldLines = 0;
  let newLines = 0;
  let hunks = 0;
  let diffMarker = false;
  let mode: "added" | "deleted" | "modified" | undefined;
  let binary: string | undefined;
  const modes = new Set<string>();
  let oldEnd = 0;
  let newEnd = 0;
  let lastContent = false;
  for (const line of lines) {
    if (line === "\\ No newline at end of file" && lastContent) {
      lastContent = false;
      continue;
    }
    lastContent = false;
    if (oldLines || newLines) {
      if (line.startsWith(" ") || line.startsWith("-")) oldLines--;
      if (line.startsWith(" ") || line.startsWith("+")) newLines--;
      if (!/^[ +\-]/.test(line) || oldLines < 0 || newLines < 0) return malformed();
      lastContent = true;
      continue;
    }
    if (line.startsWith("@@ ")) {
      if (before === undefined || after === undefined || binary) return malformed();
      const hunk = /^@@ -(\d{1,10})(?:,(\d{1,10}))? \+(\d{1,10})(?:,(\d{1,10}))? @@(?: .*)?$/.exec(line);
      if (!hunk) return malformed();
      oldLines = Number(hunk[2] ?? 1);
      newLines = Number(hunk[4] ?? 1);
      const oldStart = Number(hunk[1]);
      const newStart = Number(hunk[3]);
      if ((!oldLines && !newLines) || (oldLines && (!Number(hunk[1]) || before === null)) ||
          (newLines && (!Number(hunk[3]) || after === null)) || oldStart < oldEnd || newStart < newEnd) return malformed();
      oldEnd = oldStart + oldLines;
      newEnd = newStart + newLines;
      hunks++;
      continue;
    }
    if (hunks || binary) return malformed();
    if (line.startsWith("--- ") && before === undefined) before = marker(line, "a/");
    else if (line.startsWith("+++ ") && before !== undefined && after === undefined) after = marker(line, "b/");
    else if (/^(?:old mode|new mode|new file mode|deleted file mode) [0-7]{6}$/.test(line)) {
      const label = line.slice(0, -7);
      if (modes.has(label)) return malformed();
      modes.add(label);
      const next = line.startsWith("new file") ? "added" : line.startsWith("deleted") ? "deleted" : "modified";
      if (mode !== undefined && (next !== "modified" || mode !== next)) return malformed();
      mode = next;
    } else if (/^(?:dis)?similarity index (?:\d{1,2}|100)%$/.test(line) || /^index [a-f0-9]{4,64}\.\.[a-f0-9]{4,64}(?: [0-7]{6})?$/.test(line)) {
      continue;
    } else if (/^(?:rename|copy) (?:from|to) /.test(line)) {
      const type = line.startsWith("rename") ? "renamed" : "copied";
      if (move && move !== type) return malformed();
      move = type;
      const offset = line.indexOf(" ");
      if (line.startsWith(" from ", offset) && moveFrom === undefined) moveFrom = pathOf(line.slice(offset + 6));
      else if (line.startsWith(" to ", offset) && moveTo === undefined) moveTo = pathOf(line.slice(offset + 4));
      else return malformed();
    } else if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      binary = line.slice(13, -7);
    } else return malformed();
    diffMarker = true;
  }
  if (!diffMarker || oldLines || newLines || (before === undefined) !== (after === undefined) ||
      (before !== undefined && (!hunks || before === null && after === null)) ||
      (mode === "modified" && modes.size !== 2) ||
      (move && (!moveFrom || !moveTo || moveFrom === moveTo || mode === "added" || mode === "deleted"))) return malformed();

  // Git may leave spaces unquoted. Cross-check the two header paths with the
  // file markers or rename/copy metadata. A mode-only pair must be identical.
  const pairs = new Map<string, [string, string]>();
  for (let split = header.indexOf(" "); split >= 0; split = header.indexOf(" ", split + 1)) {
    const right = header.slice(split + 1);
    if (!right.startsWith("b/") && !right.startsWith('"b/')) continue;
    try {
      const a = pathOf(header.slice(0, split), "a/");
      const b = pathOf(right, "b/");
      if (a !== (moveFrom ?? before ?? b) || b !== (moveTo ?? after ?? a) || (!move && a !== b)) continue;
      pairs.set(JSON.stringify([a, b]), [a, b]);
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
    }
  }
  const pair = [...pairs.values()][0];
  if (!pair || pairs.size !== 1 || (moveFrom && before != null && before !== moveFrom) ||
      (moveTo && after != null && after !== moveTo)) return malformed();
  const status = move ?? (before === null ? "added" : after === null ? "deleted" : mode ?? "modified");
  if ((mode === "added" && before !== undefined && before !== null) ||
      (mode === "deleted" && after !== undefined && after !== null) || (!move && !hunks && !binary && !mode)) return malformed();
  if (binary) {
    let valid = false;
    for (let at = binary.indexOf(" and "); at >= 0; at = binary.indexOf(" and ", at + 5)) {
      try {
        const left = binary.slice(0, at);
        const right = binary.slice(at + 5);
        if ((status === "added" ? left === "/dev/null" : pathOf(left, "a/") === pair[0]) &&
            (status === "deleted" ? right === "/dev/null" : pathOf(right, "b/") === pair[1])) valid = true;
      } catch (error) {
        if (!(error instanceof OperationError)) throw error;
      }
    }
    if (!valid) return malformed();
  }
  return { path: pair[1], status, ...(move && { oldPath: pair[0] }) };
}

export function compareChanges(a: ImpactChange, b: ImpactChange): number {
  return compareText(a.path, b.path) || compareText(a.oldPath ?? "", b.oldPath ?? "") || compareText(a.status, b.status);
}

export function parseImpactDiff(diff: string): ImpactChange[] {
  if (Buffer.byteLength(diff) > MAX_IMPACT_DIFF_BYTES) {
    throw new OperationError("bad-request", "The supplied diff exceeds the 256 KiB input limit.");
  }
  if (diff.includes("\0")) return malformed();
  const lines = diff.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const changes: ImpactChange[] = [];
  const paths = new Set<string>();
  let start = 0;
  while (start < lines.length) {
    const header = lines[start];
    if (!header.startsWith("diff --git ") || header.length > 4500) return malformed();
    let end = start + 1;
    while (end < lines.length && !lines[end].startsWith("diff --git ")) end++;
    const change = section(header.slice(11), lines.slice(start + 1, end));
    if (paths.has(change.path)) return malformed();
    paths.add(change.path);
    changes.push(change);
    start = end;
  }
  return changes.sort(compareChanges);
}
