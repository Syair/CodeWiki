import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { MapFeaturesContext } from "./map-features";
import { OPEN_ADD_REFERENCE_EVENT, StructuralRepairPanel, type RepairEvidence } from "./structural-repair-panel";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));

const FEATURE = "01JD0000000000000000000001";
const PLAN = "01JD0000000000000000000002" as FeatureId;

const EVIDENCE: RepairEvidence[] = [
  { unit: "src/auth.ts#login", label: "src/auth.ts # login", broken: true, lineRange: false },
  { unit: "src/auth.ts#logout", label: "src/auth.ts # logout", broken: false, lineRange: false },
];

const replaced = {
  revision: "sha256:map-seen",
  changes: [
    {
      kind: "changed",
      item: `feature:${FEATURE}`,
      featureId: FEATURE,
      name: "Sign in",
      fields: [],
      evidence: { added: ["src/auth.ts#signIn"], removed: ["src/auth.ts#login"] },
      reverified: false,
      links: { added: [], removed: [] },
    },
  ],
};

const retired = {
  revision: "sha256:map-seen",
  changes: [{ kind: "removed", item: `feature:${FEATURE}`, featureId: FEATURE, name: "Sign in", how: "replaced", successors: ["Plan"] }],
};

const added = {
  revision: "sha256:map-seen",
  changes: [
    {
      kind: "changed",
      item: `feature:${FEATURE}`,
      featureId: FEATURE,
      name: "Sign in",
      fields: [],
      evidence: { added: ["src/search-map.ts#GET"], removed: [] },
      reverified: false,
      links: { added: [], removed: [] },
    },
  ],
};

function stubEndpoint(preview: unknown, failure?: string) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (failure) return Response.json({ error: failure }, { status: 400 });
    if (body.decision === "preview") return Response.json({ ok: true, ...(preview as object) });
    return Response.json({ ok: true, revision: "sha256:after", captured: 1 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const bodies = (fetchMock: ReturnType<typeof stubEndpoint>) =>
  fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));

function renderPanel(evidence: RepairEvidence[] = EVIDENCE) {
  return render(
    <MapFeaturesContext.Provider
      value={[
        { featureId: FEATURE as FeatureId, name: "Sign in" },
        { featureId: PLAN, name: "Plan" },
      ]}
    >
      <StructuralRepairPanel featureId={FEATURE} name="Sign in" evidence={evidence} />
    </MapFeaturesContext.Provider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("StructuralRepairPanel", () => {
  const range = { unit: "src/auth.ts#L1-1", label: "src/auth.ts L1-1", broken: false, lineRange: true };

  it("offers Replace and Add for a resolving range and reviews the new capture at HEAD", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoint({
      ...replaced,
      changes: [{ ...replaced.changes[0], evidence: { added: ["src/auth.ts#signIn"], removed: [range.unit] } }],
      capture: { commit: "abc12345".repeat(5), clean: true },
    });
    renderPanel([EVIDENCE[1]!, range]);
    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    expect(screen.getByRole("radio", { name: /Replace/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Add a Reference" })).toBeVisible();
    expect(screen.queryByRole("radio", { name: /Remove|Retire/ })).toBeNull();
    expect(screen.getByRole("option")).toHaveValue(range.unit);
    await user.type(screen.getByLabelText("New Reference"), "src/auth.ts#signIn");
    await user.click(screen.getByRole("button", { name: "Review the repair" }));
    expect(await screen.findByText(/abc12345/)).toBeVisible();
    expect(screen.getByText(range.unit).tagName).toBe("DEL");
    await user.click(screen.getByRole("button", { name: "Apply the repair" }));
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(bodies(fetchMock)[1]).toMatchObject({
      decision: "apply", revision: replaced.revision,
      repair: { kind: "replace", reference: range.unit, with: "src/auth.ts#signIn" },
    });
  });

  it("keeps Remove restricted to Broken entries after selecting a range for Replace", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoint(replaced);
    renderPanel([...EVIDENCE, range]);
    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    await user.selectOptions(screen.getByRole("combobox"), range.unit);
    await user.click(screen.getByRole("radio", { name: /Remove a Broken Reference/ }));
    expect(screen.getByRole("option")).toHaveValue(EVIDENCE[0]!.unit);
    await user.click(screen.getByRole("button", { name: "Review the repair" }));
    expect(bodies(fetchMock)[0].repair).toEqual({ kind: "remove", reference: EVIDENCE[0]!.unit });
  });

  it("replaces a Broken Reference with the one the reader names, after a review, against the revision it showed", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoint(replaced);
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    // Only the Broken Reference is offered.
    expect(screen.getByRole("option", { name: "src/auth.ts # login" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "src/auth.ts # logout" })).toBeNull();
    expect(screen.getByRole("button", { name: "Review the repair" })).toBeDisabled();

    await user.type(screen.getByLabelText("New Reference"), "src/auth.ts#signIn");
    await user.click(screen.getByRole("button", { name: "Review the repair" }));

    expect(await screen.findByRole("heading", { name: "Review the repair" })).toBeInTheDocument();
    expect(screen.getByText("src/auth.ts#login").tagName).toBe("DEL");
    expect(screen.getByText(/\+ src\/auth\.ts#signIn/).tagName).toBe("INS");

    await user.click(screen.getByRole("button", { name: "Apply the repair" }));
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const repair = { kind: "replace", reference: "src/auth.ts#login", with: "src/auth.ts#signIn" };
    expect(bodies(fetchMock)).toEqual([
      { decision: "preview", featureId: FEATURE, repair },
      { decision: "apply", featureId: FEATURE, repair, revision: "sha256:map-seen" },
    ]);
    expect(screen.getByRole("status").textContent).toMatch(/The repair was written/);
  });

  it("drops the review when the reader edits the repair, so what is applied is what was reviewed", async () => {
    const user = userEvent.setup();
    stubEndpoint(replaced);
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    await user.type(screen.getByLabelText("New Reference"), "src/auth.ts#signIn");
    await user.click(screen.getByRole("button", { name: "Review the repair" }));
    await screen.findByRole("button", { name: "Apply the repair" });

    await user.type(screen.getByLabelText("New Reference"), "X");
    expect(screen.queryByRole("button", { name: "Apply the repair" })).toBeNull();
    expect(screen.getByRole("button", { name: "Review the repair" })).toBeEnabled();
  });

  it("does not offer to remove a Feature's only Reference, and says to replace it or retire the Feature", async () => {
    const user = userEvent.setup();
    stubEndpoint(replaced);
    renderPanel([EVIDENCE[0]!]);

    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    expect(screen.getByRole("radio", { name: /Remove a Broken Reference/ })).toBeDisabled();
    expect(screen.getByText(/It is the Feature's only Reference/)).toBeInTheDocument();
  });

  it("retires the Feature with the Feature the reader names in its place, never itself", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoint(retired);
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    await user.click(screen.getByRole("radio", { name: "Retire the Feature" }));
    const successor = screen.getByLabelText("Feature that takes its place");
    expect([...(successor as HTMLSelectElement).options].map((option) => option.text)).toEqual([
      "None: the behaviour is gone from the product",
      "Plan",
    ]);
    await user.selectOptions(successor, "Plan");
    await user.click(screen.getByRole("button", { name: "Review the repair" }));

    expect(await screen.findByText(/“Sign in” leaves the map\./)).toBeInTheDocument();
    expect(screen.getByText(/Its old links lead to “Plan”/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retire the Feature" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(bodies(fetchMock)[1]).toEqual({
      decision: "apply",
      featureId: FEATURE,
      repair: { kind: "retire", successors: [PLAN] },
      revision: "sha256:map-seen",
    });
    expect(screen.getByRole("status").textContent).toMatch(/was retired/);
  });

  it("offers only Add a Reference on a Feature with no Broken Reference, and adds the one the reader names", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoint(added);
    renderPanel([{ ...EVIDENCE[1]! }]);

    expect(screen.queryByRole("button", { name: "Repair this Feature" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add a Reference" }));
    expect(screen.getAllByRole("radio").map((radio) => radio.parentElement?.textContent)).toEqual(["Add a Reference"]);
    expect(screen.queryByLabelText("Broken Reference")).toBeNull();

    await user.type(screen.getByLabelText("Reference to add"), "src/search-map.ts#GET");
    await user.click(screen.getByRole("button", { name: "Review the repair" }));
    expect((await screen.findByText(/\+ src\/search-map\.ts#GET/)).tagName).toBe("INS");
    await user.click(screen.getByRole("button", { name: "Apply the repair" }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const repair = { kind: "add", reference: "src/search-map.ts#GET" };
    expect(bodies(fetchMock)).toEqual([
      { decision: "preview", featureId: FEATURE, repair },
      { decision: "apply", featureId: FEATURE, repair, revision: "sha256:map-seen" },
    ]);
    expect(screen.getByRole("status").textContent).toMatch(/stays Stale until a Feature update judges it/);
  });

  it("offers Add a Reference beside the repairs of a Broken Reference", async () => {
    const user = userEvent.setup();
    stubEndpoint(replaced);
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    expect(screen.getAllByRole("radio").map((radio) => radio.parentElement?.textContent)).toEqual([
      "Replace a Broken Reference",
      "Remove a Broken Reference",
      "Retire the Feature",
      "Add a Reference",
    ]);
  });

  it("opens on Add a Reference when a Feature update hands over to it, for its own Feature only", async () => {
    stubEndpoint(added);
    renderPanel();

    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_ADD_REFERENCE_EVENT, { detail: "01JD0000000000000000000009" }));
    });
    expect(screen.queryByLabelText("Reference to add")).toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent(OPEN_ADD_REFERENCE_EVENT, { detail: FEATURE }));
    });
    expect(screen.getByRole("radio", { name: "Add a Reference" })).toBeChecked();
    expect(screen.getByLabelText("Reference to add")).toHaveFocus();
  });

  it("shows why a repair was refused and writes nothing", async () => {
    const user = userEvent.setup();
    const fetchMock = stubEndpoint(replaced, "src/auth.ts#logIn does not resolve.");
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Repair this Feature" }));
    await user.type(screen.getByLabelText("New Reference"), "src/auth.ts#logIn");
    await user.click(screen.getByRole("button", { name: "Review the repair" }));

    expect((await screen.findByRole("alert")).textContent).toContain("does not resolve");
    expect(bodies(fetchMock).map((body) => body.decision)).toEqual(["preview"]);
    expect(router.refresh).not.toHaveBeenCalled();
  });
});
