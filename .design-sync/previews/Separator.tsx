import { Separator } from "@syair/codewiki";

export function Horizontal() {
  return (
    <div style={{ maxWidth: 360 }}>
      <div style={{ fontSize: 14, fontWeight: 500 }}>Authentication</div>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)" }}>
        Generated from src/lib/auth.ts
      </div>
      <Separator />
      <div style={{ fontSize: 14, fontWeight: 500, marginTop: 4 }}>Routing</div>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)" }}>
        Generated from src/app/router.ts
      </div>
    </div>
  );
}

export function Vertical() {
  return (
    <div style={{ display: "flex", gap: 12, alignItems: "center", height: 20, fontSize: 13 }}>
      <span>v3</span>
      <Separator orientation="vertical" />
      <span>12 citations</span>
      <Separator orientation="vertical" />
      <span>Updated 2h ago</span>
    </div>
  );
}
