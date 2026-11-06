import { toPosixPath } from "@/lib/util/path";

/**
 * Build a VS Code deep link from an already-resolved absolute file path.
 * The HTTP adapter owns resolution/containment; this helper only normalizes
 * separators and encodes path segments for the editor URI.
 */
export function vscodeFileUri(
  absolutePath: string,
  line?: number | null,
): string {
  const normalized = toPosixPath(absolutePath);
  const encoded = normalized
    .split("/")
    .map((segment, index) =>
      index === 0 && /^[a-z]:$/i.test(segment)
        ? segment
        : encodeURIComponent(segment),
    )
    .join("/");
  const lineSuffix = line != null && line > 0 ? `:${line}` : "";
  return `vscode://file/${encoded}${lineSuffix}`;
}
