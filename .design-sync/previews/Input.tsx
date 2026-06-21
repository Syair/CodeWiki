import { Input } from "@syair/codewiki";

const field = { width: 280 } as const;
const label = { display: "block", fontSize: 13, fontWeight: 500, marginBottom: 6 } as const;
const stack = { display: "flex", flexDirection: "column", gap: 16 } as const;

export function States() {
  return (
    <div style={stack}>
      <div style={field}>
        <Input placeholder="Search wiki pages…" />
      </div>
      <div style={field}>
        <Input defaultValue="src/lib/relevance.ts" />
      </div>
      <div style={field}>
        <Input defaultValue="archived-page-7" disabled />
      </div>
      <div style={field}>
        <Input defaultValue="" aria-invalid placeholder="Page slug is required" />
      </div>
    </div>
  );
}

export function Labeled() {
  return (
    <div style={field}>
      <label style={label}>Page title</label>
      <Input defaultValue="Authentication flow" />
    </div>
  );
}
