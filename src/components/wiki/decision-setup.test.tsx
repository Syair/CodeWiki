import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DecisionSetup } from "./decision-setup";
import { DEFAULT_DECISION_SETTINGS } from "@/lib/decisions/settings";
import { DECISION_PROVIDERS } from "@/lib/decisions/catalog";
const setup = () => ({ settings: { ...DEFAULT_DECISION_SETTINGS }, providers: DECISION_PROVIDERS,
  credential: { configured: true, source: "stored" as "stored" | "environment" | null }, history: [] });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Decision setup", () => {
  it("saves toggle and mode on the server and restores the saved choice on reload", async () => {
    const state = setup(); const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "PUT") { state.settings = JSON.parse(String(init.body)); return Response.json({ settings: state.settings }); }
      return Response.json(state);
    });
    vi.stubGlobal("fetch", fetchMock); const storage = vi.spyOn(Storage.prototype, "setItem");
    const first = render(<DecisionSetup />);
    const toggle = await screen.findByRole("switch", { name: "Enable decision acceleration" });
    expect(toggle).not.toBeChecked();
    await user.click(toggle); await waitFor(() => expect(toggle).toBeChecked());
    expect(state.settings.mode).toBe("shadow");
    await user.selectOptions(screen.getByLabelText("Decision mode"), "active");
    await waitFor(() => expect(state.settings.mode).toBe("active"));
    expect(screen.getByText(/thresholds have not been calibrated/)).toBeInTheDocument();
    first.unmount(); render(<DecisionSetup />);
    expect(await screen.findByRole("switch")).toBeChecked();
    expect(screen.getByLabelText("Decision mode")).toHaveValue("active");
    expect(storage).not.toHaveBeenCalled();
  });
  it("keeps the saved state when a mutation fails", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, init) => init?.method === "PUT" ? Response.json({ error: "Cannot save" }, { status: 500 }) : Response.json(setup())));
    render(<DecisionSetup />); const toggle = await screen.findByRole("switch");
    await user.click(toggle); expect(await screen.findByRole("alert")).toHaveTextContent("Cannot save"); expect(toggle).not.toBeChecked();
  });
  it("requires a credential before enabling and saves it through the shared masked control", async () => {
    const user = userEvent.setup(); const state = setup(); state.credential = { configured: false, source: null };
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("typesafe-credential") && init?.method === "PUT") {
        state.credential = { configured: true, source: "stored" }; return Response.json({ credential: state.credential });
      }
      return Response.json(state);
    });
    vi.stubGlobal("fetch", fetchMock); render(<DecisionSetup />);
    expect(await screen.findByRole("switch")).toBeDisabled();
    const key = screen.getByLabelText("API key"); expect(key).toHaveAttribute("type", "password");
    await user.type(key, "jev-secret"); await user.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(screen.getByRole("switch")).toBeEnabled()); expect(key).toHaveValue("");
    expect(fetchMock).toHaveBeenCalledWith("/api/decisions/typesafe-credential", expect.objectContaining({ method: "PUT", body: JSON.stringify({ apiKey: "jev-secret" }) }));
  });
  it("renders environment management without exposing an editable secret", async () => {
    const state = setup(); state.credential.source = "environment";
    vi.stubGlobal("fetch", async () => Response.json(state)); render(<DecisionSetup />);
    expect(await screen.findByText("TYPESAFE_API_KEY")).toBeInTheDocument();
    expect(screen.queryByLabelText("Replace stored key")).not.toBeInTheDocument();
  });
});
