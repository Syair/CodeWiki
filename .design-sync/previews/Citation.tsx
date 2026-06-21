import { Citation } from "@syair/codewiki";

export function InlineCitations() {
  return (
    <p style={{ fontSize: 14, lineHeight: 1.7, maxWidth: 560 }}>
      When a request arrives, the middleware calls{" "}
      <Citation path="src/lib/auth/session.ts" symbol="createSession" /> to mint
      a signed cookie, then validates it on every navigation through{" "}
      <Citation path="src/lib/auth/session.ts" symbol="verifySession" />. The
      token rotation logic lives at{" "}
      <Citation path="src/lib/auth/rotate.ts" lines={[40, 52]} />, and expired
      sessions are pruned by a background job defined in{" "}
      <Citation path="src/jobs/cleanup.ts" symbol="pruneSessions" />.
    </p>
  );
}

export function PathOnlyCitation() {
  return (
    <p style={{ fontSize: 14, lineHeight: 1.7, maxWidth: 560 }}>
      The relevance index is rebuilt from{" "}
      <Citation path="src/lib/relevance/index-builder.ts" /> whenever the
      configuration in <Citation path="codewiki.config.ts" /> changes.
    </p>
  );
}
