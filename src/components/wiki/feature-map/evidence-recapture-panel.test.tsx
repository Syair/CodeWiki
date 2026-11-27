import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EvidenceRecapturePanel } from "./evidence-recapture-panel";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));

const PLAN = {
  ok: true,
  revision: "sha256:map-seen",
  head: "2b7df0ae1234",
  features: [
    { featureId: "F1", name: "Sign in", offTrunk: ["src/auth.ts#login"], state: "recapture" },
    {
      featureId: "F2",
      name: "Plan",
      offTrunk: ["src/plan.ts#plan"],
      state: "needs-judgement",
      reasons: ["src/plan.ts#plan changed since it was captured."],
    },
  ],
};

function stubEndpoint() {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.decision === "preview") return Response.json(PLAN);
    return Response.json({ ok: true, revision: "sha256:after", recaptured: ["F1"], reported: [PLAN.features[1]] });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("EvidenceRecapturePanel", () => {
  it("reviews which Features are captured again and which are left for a Feature update, then applies against that revision", async () => {
    const fetchMock = stubEndpoint();
    const user = userEvent.setup();
    render(<EvidenceRecapturePanel count={2} />);

    expect(screen.getByText(/2 Features hold Map evidence captured at a commit off/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Review capturing it again on the Trunk" }));

    expect(await screen.findByText(/captured again$/)).toHaveTextContent("Sign in: captured again");
    expect(screen.getByText(/left as it is/)).toHaveTextContent("changed since it was captured");
    await user.click(screen.getByRole("button", { name: "Capture 1 Feature again" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "1 Feature captured again on the Trunk. 1 left for a Feature update",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({ decision: "apply", revision: "sha256:map-seen" });
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  });
});
