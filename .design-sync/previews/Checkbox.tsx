import { Checkbox } from "@syair/codewiki";

const labelStyle = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  fontSize: 14,
  color: "var(--foreground)",
} as const;

const col = { display: "flex", flexDirection: "column", gap: 12 } as const;

export function States() {
  return (
    <div style={col}>
      <label style={labelStyle}>
        <Checkbox /> Track this file for drift
      </label>
      <label style={labelStyle}>
        <Checkbox defaultChecked /> Include private symbols
      </label>
      <label style={{ ...labelStyle, opacity: 0.6 }}>
        <Checkbox disabled /> Regenerate on every commit
      </label>
      <label style={{ ...labelStyle, opacity: 0.6 }}>
        <Checkbox defaultChecked disabled /> Cite line numbers
      </label>
    </div>
  );
}
