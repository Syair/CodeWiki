import { CrossLink } from "@syair/codewiki";

export function InlineCrossLinks() {
  return (
    <p style={{ fontSize: 14, lineHeight: 1.7, maxWidth: 560 }}>
      This page covers how sessions are issued. See{" "}
      <CrossLink page="Authentication" /> for the broader login flow, and{" "}
      <CrossLink page="Session Storage" /> for how tokens are persisted. The
      pruning job is documented under{" "}
      <CrossLink page="Background Jobs" />.
    </p>
  );
}
