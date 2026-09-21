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
  it("persists independent steps without enabling Consolidate, including reload", async () => {
    const state = setup(); const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "PUT") { state.settings = JSON.parse(String(init.body)); return Response.json({ settings: state.settings }); }
      return Response.json(state);
    }));
    const storage = vi.spyOn(Storage.prototype, "setItem");
    const first = render(<DecisionSetup />);
    const frontier = await screen.findByLabelText("Planning · Handoff matching");
    expect(frontier).toHaveValue("off");
    await user.selectOptions(frontier, "shadow");
    await waitFor(() => expect(frontier).toHaveValue("shadow"));
    expect(state.settings.tasks).toEqual({ consolidation: "off", frontierAlias: "shadow", scoutContext: "off" });
    await user.selectOptions(screen.getByLabelText("Planning · Scout context"), "active");
    await waitFor(() => expect(state.settings.tasks.scoutContext).toBe("active"));
    expect(screen.getByText(/thresholds have not been calibrated/)).toBeInTheDocument();
    first.unmount(); render(<DecisionSetup />);
    expect(await screen.findByLabelText("Planning · Handoff matching")).toHaveValue("shadow");
    expect(screen.getByLabelText("Planning · Scout context")).toHaveValue("active");
    expect(screen.getByLabelText("Consolidate review")).toHaveValue("off");
    expect(storage).not.toHaveBeenCalled();
  });
  it("keeps the saved state when a mutation fails", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, init) => init?.method === "PUT" ? Response.json({ error: "Cannot save" }, { status: 500 }) : Response.json(setup())));
    render(<DecisionSetup />); const frontier = await screen.findByLabelText("Planning · Handoff matching");
    await user.selectOptions(frontier, "shadow");
    expect(await screen.findByRole("alert")).toHaveTextContent("Cannot save"); expect(frontier).toHaveValue("off");
  });
  it("requires a credential for enabling but permits off, then saves through the masked control", async () => {
    const user = userEvent.setup(); const state = setup(); state.credential = { configured: false, source: null };
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("typesafe-credential") && init?.method === "PUT") {
        state.credential = { configured: true, source: "stored" }; return Response.json({ credential: state.credential });
      }
      return Response.json(state);
    });
    vi.stubGlobal("fetch", fetchMock); render(<DecisionSetup />);
    const frontier = await screen.findByLabelText("Planning · Handoff matching");
    expect(frontier.querySelector('option[value="off"]')).toBeEnabled();
    expect(frontier.querySelector('option[value="shadow"]')).toBeDisabled();
    const key = screen.getByLabelText("API key"); expect(key).toHaveAttribute("type", "password");
    await user.type(key, "jev-secret"); await user.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(frontier.querySelector('option[value="shadow"]')).toBeEnabled()); expect(key).toHaveValue("");
    expect(fetchMock).toHaveBeenCalledWith("/api/decisions/typesafe-credential", expect.objectContaining({ method: "PUT", body: JSON.stringify({ apiKey: "jev-secret" }) }));
  });
  it("renders environment management without exposing an editable secret", async () => {
    const state = setup(); state.credential.source = "environment";
    vi.stubGlobal("fetch", async () => Response.json(state)); render(<DecisionSetup />);
    expect(await screen.findByText("TYPESAFE_API_KEY")).toBeInTheDocument();
    expect(screen.queryByLabelText("Replace stored key")).not.toBeInTheDocument();
  });
});
