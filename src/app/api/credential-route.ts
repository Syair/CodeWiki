/**
 * The HTTP surface of one provider's machine-local API key
 * (`@/lib/credentials/store`): PUT stores it, DELETE removes it, and neither
 * reveals it, answering only configured/source status. A key the provider's
 * environment variable supplies is authoritative, so both verbs refuse while
 * it is set rather than store one the environment would shadow. The provider
 * declarations name the variable and the key's rules, so a new provider is a
 * new route file and nothing else.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { OperationError } from "@/lib/outcome";
import { credentialProvider, type CredentialProvider } from "@/lib/credentials/providers";
import {
  getProviderCredentialStatus,
  removeStoredProviderCredential,
  saveProviderCredential,
} from "@/lib/credentials/store";
import { handle, parseBody } from "./http-errors";

/** The key's own rules (required, bounded) are the store's; the wire only has to carry a string. */
const SaveCredential = z.object({ apiKey: z.string() }).strict();

export function credentialRoute(
  provider: CredentialProvider,
  opts: {
    /** Runs after the key changes, for a consumer that caches what it read (Agent detection). */
    onChange?: () => void;
  } = {},
): { PUT: (req: Request) => Promise<Response>; DELETE: () => Promise<Response> } {
  async function assertEditable(): Promise<void> {
    if ((await getProviderCredentialStatus(provider)).source === "environment") {
      const { name, credentialEnv } = credentialProvider(provider);
      throw new OperationError(
        "conflict",
        `${name} is managed by ${credentialEnv}. Change the environment variable and restart CodeWiki.`,
      );
    }
  }
  return {
    PUT: (req) =>
      handle(async () => {
        await assertEditable();
        const { apiKey } = await parseBody(req, SaveCredential);
        await saveProviderCredential(provider, apiKey);
        opts.onChange?.();
        return NextResponse.json({ credential: { configured: true, source: "stored" } });
      }),
    DELETE: () =>
      handle(async () => {
        await assertEditable();
        await removeStoredProviderCredential(provider);
        opts.onChange?.();
        return NextResponse.json({ credential: { configured: false, source: null } });
      }),
  };
}
