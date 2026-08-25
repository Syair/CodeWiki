/**
 * The bounded-tail rule for retained agent output.
 *
 * Any store that holds agent stdout for a polling client needs the same three
 * properties: a hard UTF-8 byte ceiling (the snapshot ships over HTTP), a tail
 * rather than a head (the interesting output is the most recent), and a marker
 * that survives repeated appends so a truncated log never silently re-grows
 * past its budget.
 *
 * Written once here because `outline-state` and `gen-run` must agree: a reader
 * comparing a Planning log against a generation log should not have to know
 * which module truncated it.
 */

export const STDOUT_TRUNCATION_MARKER = "[... earlier agent output truncated ...]\n";

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Keep a valid UTF-8 suffix without beginning in the middle of a code point. */
export function utf8Tail(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return value;
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

export function appendBoundedStdout(
  current: string,
  chunk: string,
  maxBytes: number,
): string {
  if (maxBytes <= 0) return "";
  const wasTruncated = current.startsWith(STDOUT_TRUNCATION_MARKER);
  const tail = wasTruncated
    ? current.slice(STDOUT_TRUNCATION_MARKER.length)
    : current;
  const combined = tail + chunk;
  if (!wasTruncated && utf8Bytes(combined) <= maxBytes) return combined;

  const shortMarker = "[truncated]\n";
  const marker =
    utf8Bytes(STDOUT_TRUNCATION_MARKER) <= maxBytes
      ? STDOUT_TRUNCATION_MARKER
      : utf8Bytes(shortMarker) <= maxBytes
        ? shortMarker
        : utf8Tail(shortMarker, maxBytes);
  const tailBudget = Math.max(0, maxBytes - utf8Bytes(marker));
  return marker + utf8Tail(combined, tailBudget);
}
