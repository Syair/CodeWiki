#!/usr/bin/env node
import { LOCAL_TOKEN_HEADER } from "./local-auth.mjs";

/** Error returned by the local project registry during CLI target selection. */
class TargetSelectionError extends Error {
  constructor(request, status, detail) {
    super(`${request} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "TargetSelectionError";
    this.status = status;
  }
}

async function responseDetail(response) {
  const body = (await response.text().catch(() => "")).trim();
  if (!body) return response.statusText?.trim() ?? "";
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string") return parsed.error;
      if (typeof parsed.message === "string") return parsed.message;
    }
  } catch {
    // Plain-text error bodies are already concise enough for the CLI.
  }
  return body.replace(/\s+/g, " ").slice(0, 500);
}

async function checkedPost(fetchImpl, request, endpoint, body, localToken) {
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [LOCAL_TOKEN_HEADER]: localToken,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new TargetSelectionError(
      request,
      response.status,
      await responseDetail(response),
    );
  }
}

/** Register and select an explicit CLI target, aborting at the first failure. */
export async function selectExplicitTarget({
  url,
  target,
  localToken,
  fetchImpl = fetch,
}) {
  await checkedPost(
    fetchImpl,
    "project registration",
    `${url}/api/projects`,
    { path: target },
    localToken,
  );
  await checkedPost(
    fetchImpl,
    "current-project selection",
    `${url}/api/projects/current`,
    { path: target, requireOwnCheckout: true },
    localToken,
  );
}
