import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  chmod,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";

const HOME_DIR = homedir();
const SECRETS_PATH = join(HOME_DIR, "secrets.json");
const SECRETS_LOCK_DIR = join(HOME_DIR, ".codewiki", ".locks", "secrets");
const MAX_API_KEY_LENGTH = 4096;

type SecretFile = {
  version: 1;
  providers: {
    deepseek?: { apiKey: string };
  };
};

export type DeepSeekCredentialSource = "environment" | "stored";

export type DeepSeekCredentialStatus = {
  configured: boolean;
  source: DeepSeekCredentialSource | null;
};

export type DeepSeekCredential = {
  apiKey: string;
  source: DeepSeekCredentialSource;
};

function emptySecretFile(): SecretFile {
  return { version: 1, providers: {} };
}

function parseSecretFile(text: string): SecretFile | null {
  try {
    const parsed = JSON.parse(text) as Partial<SecretFile>;
    const apiKey = parsed.providers?.deepseek?.apiKey;
    if (parsed.version !== 1 || typeof parsed.providers !== "object") return null;
    return {
      version: 1,
      providers: {
        ...(typeof apiKey === "string" && apiKey.trim() ? { deepseek: { apiKey } } : {}),
      },
    };
  } catch {
    return null;
  }
}

function readStoredSync(): SecretFile {
  try {
    return parseSecretFile(readFileSync(SECRETS_PATH, "utf8")) ?? emptySecretFile();
  } catch {
    return emptySecretFile();
  }
}

async function readStored(): Promise<SecretFile> {
  try {
    return parseSecretFile(await readFile(SECRETS_PATH, "utf8")) ?? emptySecretFile();
  } catch {
    return emptySecretFile();
  }
}

/** Create and publish the secret file without ever staging world-readable bytes. */
async function writeRestricted(contents: string): Promise<void> {
  const staged = `${SECRETS_PATH}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(staged, "wx", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(staged, SECRETS_PATH);
    await chmod(SECRETS_PATH, 0o600).catch(() => {});
  } finally {
    await handle?.close().catch(() => {});
    await rm(staged, { force: true }).catch(() => {});
  }
}

function normalizeApiKey(value: string): string {
  const apiKey = value.trim();
  if (!apiKey) throw new Error("DeepSeek API key is required");
  if (apiKey.length > MAX_API_KEY_LENGTH) {
    throw new Error(`DeepSeek API key must be at most ${MAX_API_KEY_LENGTH} characters`);
  }
  return apiKey;
}

/** Environment configuration is authoritative over the machine-local store. */
export function getDeepSeekCredential(): DeepSeekCredential | null {
  const fromEnvironment = process.env.DEEPSEEK_API_KEY?.trim();
  if (fromEnvironment) return { apiKey: fromEnvironment, source: "environment" };
  const stored = readStoredSync().providers.deepseek?.apiKey.trim();
  return stored ? { apiKey: stored, source: "stored" } : null;
}

export function getDeepSeekCredentialStatus(): DeepSeekCredentialStatus {
  const credential = getDeepSeekCredential();
  return credential
    ? { configured: true, source: credential.source }
    : { configured: false, source: null };
}

export async function saveDeepSeekCredential(value: string): Promise<void> {
  const apiKey = normalizeApiKey(value);
  await withCrossProcessLock(SECRETS_LOCK_DIR, async () => {
    const secrets = await readStored();
    secrets.providers.deepseek = { apiKey };
    await writeRestricted(JSON.stringify(secrets, null, 2));
  });
}

export async function removeStoredDeepSeekCredential(): Promise<void> {
  await withCrossProcessLock(SECRETS_LOCK_DIR, async () => {
    const secrets = await readStored();
    delete secrets.providers.deepseek;
    if (Object.keys(secrets.providers).length === 0) {
      await rm(SECRETS_PATH, { force: true });
      return;
    }
    await writeRestricted(JSON.stringify(secrets, null, 2));
  });
}

/** Exported for operator diagnostics and tests; never exposed through HTTP. */
export function credentialStorePath(): string {
  return SECRETS_PATH;
}
