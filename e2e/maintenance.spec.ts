import { expect, test, type Page } from "@playwright/test";
import { clickUntil, projectUrl } from "./helpers";

/**
 * Journey — the maintenance surfaces. Drift is "the one maintenance
 * surface"; Coverage, the Coverage Map, Model setup, and Ask sit
 * alongside it. Each check here is content-agnostic (no page is addressed by
 * title) and agent-agnostic (no assertion requires `claude`/`codex`/DeepSeek
 * to be installed or configured) — these routes render and behave the same
 * whether or not a coding Agent is on PATH.
 */

/** A GitHub Actions run, whose e2e job checks out full history (ci.yml). */
const CI_CHECKOUT = Boolean(process.env.CI);

/** Collect console/page errors the way graph.spec does, for the run of `body`. */
async function collectConsoleErrors(page: Page, body: () => Promise<void>) {
  const errors: string[] = [];
  const onConsole = (message: { type(): string; text(): string }) => {
    if (message.type() === "error") errors.push(message.text());
  };
  const onPageError = (error: Error) => errors.push(error.message);
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  try {
    await body();
  } finally {
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
  }
  return errors;
}

test.describe("Drift", () => {
  test("loads with an h1, no console errors, and a row opens its page", async ({
    page,
  }) => {
    const errors = await collectConsoleErrors(page, async () => {
      await page.goto(await projectUrl(page, "/wiki/drift"));
      await expect(page.locator("main h1")).toHaveText("Drift");
    });
    expect(errors).toEqual([]);

    // The wiki-wide summary renders whatever the fixture wiki's freshness is:
    // addressed by its landmark and row labels, never by the figures in it.
    const summary = page.getByRole("region", { name: "Wiki freshness summary" });
    await expect(summary).toBeVisible();
    await expect(summary.getByRole("term")).toHaveText([
      "Attention",
      "Lag",
      "Areas",
      "Lag counted at",
    ]);

    // Lag is counted on the Trunk basis and named by its label, `<ref>@<sha>`
    // CI's checkout (fetch-depth 0) has no local main on a pull
    // request, and one equal to origin/main on a push, so there the basis is
    // the Tracking ref: this is what proves the e2e job reads one. A local
    // clone's main may be ahead of origin/main, which makes main the basis, so
    // elsewhere either ref is accepted. Only the label's shape is asserted,
    // never the commit it names.
    const basis = CI_CHECKOUT
      ? /^origin\/main@[0-9a-f]{12}\b/
      : /^(?:origin\/)?main@[0-9a-f]{12}\b/;
    const countedAt = summary
      .locator("dt", { hasText: "Lag counted at" })
      .locator("xpath=following-sibling::dd[1]");
    await expect(countedAt).toHaveText(basis);
    // The header names the same basis, so one commit is never named two ways.
    const label = basis.exec((await countedAt.textContent()) ?? "")?.[0];
    expect(label).toBeTruthy();
    await expect(page.getByText(/^wiki-wide freshness/)).toContainText(label!);

    // Interaction: open the first listed page from its row. Independent of
    // drift state — this repo's checked-in wiki always has at least one page,
    // whatever state it is currently in. Scoped away from `#wiki-navigation`
    // (the sidebar forest, present on every wiki route) by ancestor, since
    // both surfaces link to the same `/wiki/*` page URLs.
    const link = page
      .locator(
        'xpath=//a[contains(@href,"/wiki/") and not(ancestor::*[@id="wiki-navigation"])]',
      )
      .first();
    await expect(link).toBeVisible();
    await link.click();

    await expect(page.locator("main h1").first()).toBeVisible();
    await expect(page).not.toHaveURL(/\/wiki\/drift$/);
  });
});

test.describe("Coverage", () => {
  test("loads with an h1, no console errors, and the Map toggle navigates", async ({
    page,
  }) => {
    const errors = await collectConsoleErrors(page, async () => {
      await page.goto(await projectUrl(page, "/wiki/coverage"));
      await expect(page.locator("main h1")).toHaveText("Coverage");
    });
    expect(errors).toEqual([]);

    // Interaction: the List/Map toggle is always rendered once the target has
    // any source files, which this repo does.
    await page.getByRole("link", { name: /^Map$/ }).click();

    await expect(page).toHaveURL(/\/wiki\/coverage\/map$/);
    await expect(page.locator("main h1")).toHaveText("Coverage Map");
  });
});

test.describe("Coverage map", () => {
  test("loads with an h1, no console errors, an svg canvas, and List navigates back", async ({
    page,
  }) => {
    const errors = await collectConsoleErrors(page, async () => {
      await page.goto(await projectUrl(page, "/wiki/coverage/map"));
      await expect(page.locator("main h1")).toHaveText("Coverage Map");
    });
    expect(errors).toEqual([]);

    // The map is drawn as an svg, same technique as graph.spec's canvas check
    // — scoped to the map's own aria-labelled svg, not the header's icon svgs.
    await expect(
      page.locator('main svg[aria-label="Interactive Coverage Map"]'),
    ).toBeVisible();

    // Interaction: List returns to the flat Coverage view.
    await page.getByRole("link", { name: /^List$/ }).click();

    await expect(page).toHaveURL(/\/wiki\/coverage$/);
    await expect(page.locator("main h1")).toHaveText("Coverage");
  });
});

test.describe("Model setup", () => {
  test("loads with an h1, no console errors, and shows the Agent list plus the DeepSeek control unconfigured", async ({
    page,
  }) => {
    const errors = await collectConsoleErrors(page, async () => {
      await page.goto(await projectUrl(page, "/wiki/models"));
      await expect(page.locator("main h1")).toHaveText("Model setup");
    });
    expect(errors).toEqual([]);

    // The Agent list section: one section per feature profile.
    await expect(
      page.getByRole("heading", { name: "Planning & survey" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Page writing" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Maintenance" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Ask", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Workspace Ask", exact: true })).toBeVisible();

    // The DeepSeek credential control, in whatever state this machine holds.
    const deepseekSection = page.getByRole("heading", {
      name: "DeepSeek API credential",
    });
    await expect(deepseekSection).toBeVisible();

    const environmentManaged = page.getByText(/Managed by/i);
    if (await environmentManaged.isVisible().catch(() => false)) {
      // DEEPSEEK_API_KEY set in the environment — the form isn't rendered at
      // all, so there is nothing to interact with here without touching a
      // real credential. The section heading and status are enough.
      return;
    }

    // Not environment-managed: the key form renders, whether or not a key is
    // already stored. Interaction: focus the field without entering
    // anything into it — this exercises the control without ever typing a
    // credential (this suite must never type one).
    // The field's label reads "API key" the first time and "Replace stored
    // key" once one is already saved — match on "key" so either state works.
    // Scoped to the DeepSeek region: the Decision acceleration section below
    // renders its provider's credential form too, once its settings load.
    const keyInput = page
      .getByRole("region", { name: "DeepSeek API credential" })
      .getByLabel(/key/i);
    await expect(keyInput).toBeVisible();
    await keyInput.click();
    await expect(keyInput).toBeFocused();
    await expect(keyInput).toHaveValue("");
  });
});

test.describe("Ask", () => {
  test("keeps a draft across promotion and Agent setup, without sending before setup", async ({ page }) => {
    await page.route("**/api/agents*", route => route.fulfill({ json: { agents: [] } }));
    await page.goto(await projectUrl(page, "/wiki/features"));
    const dialog = page.getByRole("dialog", { name: "Ask the wiki" });
    await clickUntil(page.getByRole("button", { name: "Ask the wiki" }), dialog);
    const draft = "How is a changed checkout handled?";
    await dialog.getByRole("textbox", { name: "Question" }).fill(draft);
    await expect(dialog.getByRole("button", { name: "Send question" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Open as full page" }).click();
    await expect(page.getByRole("heading", { name: "Ask", exact: true })).toBeVisible();
    const field = page.getByRole("textbox", { name: "Question" });
    await expect(field).toHaveValue(draft);
    await page.getByRole("link", { name: "Set up an Agent for Ask" }).click();
    await page.getByRole("link", { name: /Return to task/ }).click();
    await expect(field).toHaveValue(draft);
    await expect(page.getByRole("button", { name: "Send question" })).toBeDisabled();
  });

  test("full page: loads with an h1, no console errors, and typing enables Send with an Agent", async ({
    page,
  }) => {
    await page.route("**/api/agents*", route => route.fulfill({ json: { agents: [
      { id: "codex", name: "Codex", transport: "cli", available: true, version: null },
    ] } }));
    const errors = await collectConsoleErrors(page, async () => {
      await page.goto(await projectUrl(page, "/wiki/ask"));
      await expect(page.locator("h1")).toHaveText("Ask");
    });
    expect(errors).toEqual([]);

    const input = page.getByRole("textbox", { name: "Question" });
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();

    const send = page.getByRole("button", { name: "Send question" });
    await expect(send).toBeDisabled();

    // Interaction: typing is agent- and content-independent. Not clicking
    // Send — that would fire a real turn against whatever Agent is
    // configured, which this suite must not depend on.
    await input.fill("What does this wiki cover?");
    await expect(send).toBeEnabled();
  });

  test("a composing Enter keeps the question, Shift+Enter adds a line, and Enter sends once", async ({ page }) => {
    await page.route("**/api/agents*", route => route.fulfill({ json: { agents: [
      { id: "codex", name: "Codex", transport: "cli", available: true, version: null },
    ] } }));
    const asked: string[] = [];
    await page.route("**/api/ask", route => {
      asked.push(route.request().postDataJSON().question);
      return route.fulfill({ status: 503, json: { error: "Try again shortly" } });
    });
    await page.goto(await projectUrl(page, "/wiki/ask"));
    const input = page.getByRole("textbox", { name: "Question" });
    await input.fill("Test ");
    await expect(page.getByRole("button", { name: "Send question" })).toBeEnabled();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "pin", selectionStart: 3, selectionEnd: 3 });
    await expect(input).toHaveValue("Test pin");
    // The IME consumes the character event. Send the physical key events
    // during Chromium composition, then let the IME commit its candidate.
    await input.evaluate(el => el.addEventListener("keydown", e => {
      if (!(e instanceof KeyboardEvent)) return;
      el.setAttribute("data-composing-key", `${e.key}:${e.isComposing}`);
    }, { once: true }));
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
    await cdp.send("Input.dispatchKeyEvent", { ...enter, type: "rawKeyDown" });
    await cdp.send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
    await expect(input).toHaveAttribute("data-composing-key", "Enter:true");
    await cdp.send("Input.insertText", { text: "拼" });
    await expect(input).toHaveValue("Test 拼");
    await input.press("Shift+Enter");
    await page.keyboard.insertText("音");
    await expect(input).toHaveValue("Test 拼\n音");
    expect(asked).toEqual([]);
    await input.press("Enter");
    await expect(page.getByText("Try again shortly")).toBeVisible();
    await expect(input).toHaveValue("Test 拼\n音");
    expect(asked).toEqual(["Test 拼\n音"]);
  });

  test("overlay: opens from the reader, shows the input, and Escape closes it", async ({
    page,
  }) => {
    const errors = await collectConsoleErrors(page, async () => {
      await page.goto("/");
      await expect(page).toHaveURL(/\/wiki\//);
    });
    expect(errors).toEqual([]);

    const trigger = page.getByRole("button", { name: "Ask the wiki" });
    await expect(trigger).toBeVisible();

    // `clickUntil`, not a bare `click()`: the floating button is server-
    // rendered before React attaches its handler, so a single click lands on
    // nothing about one run in four and no later click is ever sent. Same race
    // the palette's helpers already document.
    const dialog = page.locator("[role=dialog][aria-label='Ask the wiki']");
    await clickUntil(trigger, dialog);
    await expect(dialog).toBeVisible();
    const input = dialog.getByRole("textbox", { name: "Question" });
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();

    await page.keyboard.press("Escape");

    await expect(dialog).toBeHidden();
  });
});
