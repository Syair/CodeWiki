import { CodeEmbed } from "@syair/codewiki";

const createSessionSource = `export async function createSession(userId: string) {
  const token = await signToken({ sub: userId });
  const expires = new Date(Date.now() + SESSION_TTL_MS);

  await db.sessions.insert({ userId, token, expires });

  cookies().set("cw_session", token, {
    httpOnly: true,
    secure: true,
    expires,
  });

  return { token, expires };
}`;

export function HighlightedCodeEmbed() {
  return (
    <div style={{ maxWidth: 620 }}>
      <CodeEmbed
        path="src/lib/auth/session.ts"
        symbol="createSession"
        language="typescript"
        code={createSessionSource}
        highlight={[6, 7, 8, 9, 10]}
      />
    </div>
  );
}
