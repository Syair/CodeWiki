import { Screenshot, ScreenshotAnnotation } from "@syair/codewiki";

const shot =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#f1f5f9"/><rect x="0" y="0" width="640" height="44" fill="#0f172a"/><rect x="16" y="14" width="120" height="16" rx="4" fill="#94a3b8"/><rect x="24" y="80" width="200" height="240" rx="8" fill="#e2e8f0"/><rect x="248" y="80" width="368" height="120" rx="8" fill="#ffffff" stroke="#cbd5e1"/><rect x="248" y="216" width="368" height="104" rx="8" fill="#ffffff" stroke="#cbd5e1"/></svg>',
  );

// ScreenshotAnnotation is a marker read by Screenshot, so it is shown in context.
export function AnnotationMarkers() {
  return (
    <div style={{ maxWidth: 560 }}>
      <Screenshot
        src={shot}
        alt="CodeWiki citation panel with annotated regions"
        caption="Numbered markers pin each annotation to a region of the screenshot"
      >
        <ScreenshotAnnotation
          marker="1"
          x={40}
          y={26}
          w={55}
          h={28}
          label="Citation chip linking the paragraph to src/lib/auth/session.ts"
        />
        <ScreenshotAnnotation
          marker="2"
          x={40}
          y={62}
          w={55}
          h={24}
          label="Related-pages rail surfacing modules with overlapping symbols"
        />
      </Screenshot>
    </div>
  );
}
