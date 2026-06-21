import { Badge } from "@syair/codewiki";

const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;

export function Variants() {
  return (
    <div style={row}>
      <Badge>12 citations</Badge>
      <Badge variant="secondary">draft</Badge>
      <Badge variant="destructive">drift</Badge>
      <Badge variant="outline">v3</Badge>
      <Badge variant="ghost">cached</Badge>
      <Badge variant="link">View source</Badge>
    </div>
  );
}

export function PageStatuses() {
  return (
    <div style={row}>
      <Badge>published</Badge>
      <Badge variant="secondary">regenerating</Badge>
      <Badge variant="destructive">3 stale sources</Badge>
      <Badge variant="outline">auto-generated</Badge>
    </div>
  );
}
