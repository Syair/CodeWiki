import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeepSeekCredentialControl } from "./deepseek-credential-control";
import type { Agent } from "./use-agents";

const deepseek = (source: "environment" | "stored" | null): Agent => ({
  id: "deepseek",
  name: "DeepSeek API",
  transport: "api",
  binary: null,
  available: source !== null,
  path: null,
  version: null,
  api: {
    provider: "deepseek",
    providerName: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    credentialEnv: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-v4-flash",
    credentialSource: source,
  },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DeepSeekCredentialControl", () => {
  it("submits a masked key, clears it, and never writes browser storage", async () => {
    const user = userEvent.setup();
    const secret = "sk-entered-once";
    // Declare the fetch signature so `mock.calls[0][1]` is typed: an
    // argument-less `vi.fn` infers a zero-length tuple, and indexing it is a
    // compile error rather than an undefined at runtime.
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => Response.json({ credential: { configured: true, source: "stored" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const storageWrite = vi.spyOn(Storage.prototype, "setItem");
    const onRefresh = vi.fn(async () => null);
    render(<DeepSeekCredentialControl agent={deepseek(null)} onRefresh={onRefresh} />);

    const input = screen.getByLabelText("API key");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "off");
    await user.type(input, secret);
    await user.click(screen.getByRole("button", { name: "Save key" }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agents/deepseek-credential",
      expect.objectContaining({ method: "PUT" }),
    );
    const request = fetchMock.mock.calls[0][1]!;
    expect(JSON.parse(String(request.body))).toEqual({ apiKey: secret });
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(input).toHaveValue("");
    expect(screen.getByRole("status")).toHaveTextContent("API key saved");
    expect(storageWrite).not.toHaveBeenCalled();
  });

  it("offers removal only for a machine-stored credential", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () =>
      Response.json({ credential: { configured: false, source: null } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn(async () => null);
    render(<DeepSeekCredentialControl agent={deepseek("stored")} onRefresh={onRefresh} />);

    expect(screen.getByText("~/.codewiki/secrets.json")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove key" }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/agents/deepseek-credential",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("shows environment-managed status without an editable key field", () => {
    render(
      <DeepSeekCredentialControl
        agent={deepseek("environment")}
        onRefresh={vi.fn(async () => null)}
      />,
    );

    expect(screen.getByText(/Environment configuration takes precedence/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/API key|Replace stored key/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /key/i })).not.toBeInTheDocument();
  });
});
