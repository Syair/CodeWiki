import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
  Button,
} from "@syair/codewiki";

export function Open() {
  return (
    <div style={{ maxWidth: 360, display: "flex", flexDirection: "column", gap: 8 }}>
      <Collapsible defaultOpen>
        <CollapsibleTrigger render={<Button variant="ghost" size="sm">Sources (4)</Button>} />
        <CollapsibleContent>
          <div
            style={{
              fontSize: 13,
              color: "var(--muted-foreground)",
              display: "flex",
              flexDirection: "column",
              gap: 4,
              paddingTop: 8,
            }}
          >
            <span>src/lib/auth.ts</span>
            <span>src/lib/session.ts</span>
            <span>src/app/login/route.ts</span>
            <span>src/middleware.ts</span>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
