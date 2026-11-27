import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { FeatureChartView, FeaturePageView } from "@/lib/wiki/reader/feature-view-model";
import { ChartLinkRow, PageLinkRow } from "./feature-detail";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));

const FEATURE = { featureId: "01JD0000000000000000000001", name: "Sign in" } as Feature;
const GONE = "01JD00000000000000000000G0" as PageId;
const SUCCESSOR = { id: "01JD00000000000000000000S0" as PageId, title: "Auth flow", url: "/wiki/auth-flow", slug: "auth-flow" };

function stubEndpoint(preview: object, applied: object = { ok: true, state: "bound", revision: "sha256:after" }) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.decision === "preview") return Response.json({ ok: true, ...preview });
    return Response.json({ ...applied, successor: { pageId: SUCCESSOR.id, title: SUCCESSOR.title } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const bodies = (fetchMock: ReturnType<typeof stubEndpoint>) =>
  fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));

afterEach(() => {
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("a Feature's link to a dissolved Page", () => {
  it("needs repair, names the successor, and binds to it only against the revision the review was shown", async () => {
    const fetchMock = stubEndpoint({
      state: "bind",
      revision: "sha256:map-seen",
      successor: { pageId: SUCCESSOR.id, title: SUCCESSOR.title },
    });
    const link: FeaturePageView = { state: "missing", pageId: GONE, successor: SUCCESSOR };
    render(<ul><PageLinkRow link={link} returnTo={FEATURE} /></ul>);

    expect(screen.getByText("Needs repair")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Auth flow" })).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Review the binding" }));
    expect(await screen.findByText(/will lead to “Auth flow”/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Bind to the successor" }));

    expect(await screen.findByRole("status")).toHaveTextContent("now leads to “Auth flow”");
    expect(bodies(fetchMock)).toEqual([
      { decision: "preview", featureId: FEATURE.featureId, link: { kind: "page", pageId: GONE } },
      {
        decision: "apply",
        featureId: FEATURE.featureId,
        link: { kind: "page", pageId: GONE },
        revision: "sha256:map-seen",
      },
    ]);
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  });

  it("is only missing, with nothing to bind, when the wiki recorded no successor", () => {
    render(<ul><PageLinkRow link={{ state: "missing", pageId: GONE }} returnTo={FEATURE} /></ul>);
    expect(screen.getByText("Missing")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers a State chart link only to a successor holding a chart of the same id", () => {
    const chart = (holdsChart: boolean): FeatureChartView => ({
      state: "unavailable",
      ownerPageId: GONE,
      chartId: "sign-in",
      resolution: { status: "owner-missing", successor: { owner: SUCCESSOR, holdsChart } },
    });

    const { unmount } = render(<ul><ChartLinkRow link={chart(true)} returnTo={FEATURE} /></ul>);
    expect(screen.getByText("Needs repair")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review the binding" })).toBeInTheDocument();
    unmount();

    render(<ul><ChartLinkRow link={chart(false)} returnTo={FEATURE} /></ul>);
    expect(screen.getByText("Missing")).toBeInTheDocument();
    expect(screen.getByText(/holds no chart of that id, so there is nothing to bind it to/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
