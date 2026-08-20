import { expect, test, type Page } from "@playwright/test";

const PROPOSAL_COUNT = 18;

function campaignQueuePayload() {
  const items = Array.from({ length: PROPOSAL_COUNT }, (_, index) => ({
    id: `proposal-${index + 1}`,
    title: `Campaign proposal ${index + 1}`,
    type: "flow",
    status: "ready" as const,
    reviewHash: "a".repeat(64),
    purpose: `Document the behavior for campaign proposal ${index + 1}.`,
    topic: `Campaign proposal topic ${index + 1}.`,
    candidateReferences: [{ kind: "file", path: `src/campaign-${index + 1}.ts` }],
    areaFiles: [`src/campaign-${index + 1}.ts`],
    targetFiles: [`src/campaign-${index + 1}.ts`],
    sourceSliceIds: [`slice-${index + 1}`],
    evidence: {
      sourceSliceIds: [`slice-${index + 1}`],
      targetFiles: [`src/campaign-${index + 1}.ts`],
      nearbyPageIds: [],
      areaIds: [],
      handoffs: [],
      evidenceHash: `evidence-${index + 1}`,
      noveltyMatches: [],
    },
    createdAt: "2026-08-20T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
  }));

  return {
    campaign: null,
    queue: {
      items,
      counts: { ready: items.length, approved: 0, generating: 0 },
      staleRequeued: 0,
    },
  };
}

async function mockPlanRoutes(page: Page, stateDelayMs = 0) {
  await page.route("**/api/outline/campaign/queue", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(campaignQueuePayload()),
    });
  });

  await page.route("**/api/outline/state", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    if (stateDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, stateDelayMs));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ phase: "idle" }),
    });
  });
}

async function expectCampaignQueueToScroll(page: Page) {
  const queue = page.getByRole("region", { name: "Campaign proposal queue" });
  await expect(queue).toBeVisible();

  const scrollRoot = page
    .locator("section[aria-label='Coverage campaign']")
    .locator("xpath=..");
  const before = await scrollRoot.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    scrollTop: element.scrollTop,
  }));
  expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);

  await scrollRoot.hover();
  await page.mouse.wheel(0, 1_200);
  await expect
    .poll(() => scrollRoot.evaluate((element) => element.scrollTop), { timeout: 3_000 })
    .toBeGreaterThan(before.scrollTop);

  const lastProposal = page.getByText(`Campaign proposal ${PROPOSAL_COUNT}`, { exact: true });
  await expect(lastProposal).toBeVisible();
  const rootBox = await scrollRoot.boundingBox();
  const lastBox = await lastProposal.boundingBox();
  if (!rootBox || !lastBox) throw new Error("Could not measure the PlanShell scroll container.");
  const remaining = Math.max(0, lastBox.y + lastBox.height - (rootBox.y + rootBox.height - 8));
  if (remaining > 0) await page.mouse.wheel(0, Math.ceil(remaining));
  await expect
    .poll(() =>
      lastProposal.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const root = element.closest("section[aria-label='Coverage campaign']")?.parentElement;
        if (!root) return false;
        const rootRect = root.getBoundingClientRect();
        return rect.top >= rootRect.top && rect.bottom <= rootRect.bottom;
      }),
      { timeout: 3_000 },
    )
    .toBe(true);
}

test.describe("Plan campaign proposal queue", () => {
  test("scrolls the queue while PlanShell state is loading", async ({ page }) => {
    await mockPlanRoutes(page, 2_000);
    await page.goto("/wiki/plan");
    await expectCampaignQueueToScroll(page);
  });

  test("scrolls the queue after PlanShell state loads", async ({ page }) => {
    await mockPlanRoutes(page);
    await page.goto("/wiki/plan");
    await expect(
      page.locator("section[aria-label='Coverage campaign']").locator("xpath=.."),
    ).toHaveClass(/min-w-0/);
    await expectCampaignQueueToScroll(page);
  });
});
