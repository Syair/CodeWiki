/**
 * Plain text that names code in backticks, as a Page heading or a Feature
 * map's scope does, with each name set as code instead of showing its
 * backticks. Only complete pairs are read, so a lone backtick stays itself.
 */
export function InlineCode({ text }: { text: string }) {
  return text.split(/(`[^`]+`)/).map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="font-mono text-[0.92em]">
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  );
}
