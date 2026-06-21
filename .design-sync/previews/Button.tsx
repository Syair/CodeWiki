import { Button } from "@syair/codewiki";

const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;

export function Variants() {
  return (
    <div style={row}>
      <Button>Generate wiki</Button>
      <Button variant="secondary">Preview</Button>
      <Button variant="outline">Open file</Button>
      <Button variant="ghost">Dismiss</Button>
      <Button variant="destructive">Delete page</Button>
      <Button variant="link">View source</Button>
    </div>
  );
}

export function Sizes() {
  return (
    <div style={row}>
      <Button size="xs">Extra small</Button>
      <Button size="sm">Small</Button>
      <Button size="default">Default</Button>
      <Button size="lg">Large</Button>
    </div>
  );
}

export function States() {
  return (
    <div style={row}>
      <Button>Enabled</Button>
      <Button disabled>Disabled</Button>
      <Button variant="outline" disabled>
        Disabled outline
      </Button>
    </div>
  );
}
