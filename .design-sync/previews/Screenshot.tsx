import { Screenshot, ScreenshotAnnotation } from "@syair/codewiki";

const shot =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#f1f5f9"/><rect x="0" y="0" width="640" height="44" fill="#0f172a"/><rect x="16" y="14" width="120" height="16" rx="4" fill="#94a3b8"/><rect x="24" y="80" width="200" height="240" rx="8" fill="#e2e8f0"/><rect x="248" y="80" width="368" height="120" rx="8" fill="#ffffff" stroke="#cbd5e1"/><rect x="248" y="216" width="368" height="104" rx="8" fill="#ffffff" stroke="#cbd5e1"/></svg>',
  );

export function AnnotatedReader() {
  return (
    <div style={{ maxWidth: 560 }}>
      <Screenshot
        src={shot}
        alt="CodeWiki reader with the page tree and citation panel"
        caption="The wiki reader: page tree on the left, generated prose with citations on the right"
      >
        <ScreenshotAnnotation
          marker="1"
          x={3}
          y={22}
          w={32}
          h={66}
          label="Page tree — the generated outline you can reorder and prune"
        />
        <ScreenshotAnnotation
          marker="2"
          x={38}
          y={22}
          w={59}
          h={33}
          label="Generated prose with inline citations back to the source"
        />
      </Screenshot>
    </div>
  );
}
