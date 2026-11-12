import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const css = readFileSync("src/app/tooltip-motion.css", "utf8");

// Unlayered, so it beats the layered `animation` shorthand: every animation
// starts held, so a slow runner cannot let the 150ms one finish (and leave
// getAnimations() empty) before the test reads it.
const held = ".codewiki-tooltip { animation-play-state: paused; }";

for (const side of ["top", "bottom", "left", "right", "inline-start", "inline-end"]) {
  test(`tooltip enters from the ${side} edge and exits without sliding`, async ({ page }) => {
    await page.setContent(`<style>:root { --spacing: .25rem; } ${css} ${held}</style>
      <div class="codewiki-tooltip" data-open data-side="${side}">Tooltip</div>`);
    const tooltip = page.locator(".codewiki-tooltip");
    const enter = await tooltip.evaluate((element) => {
      const animation = element.getAnimations()[0];
      animation.pause();
      animation.currentTime = 0;
      const style = getComputedStyle(element);
      const matrix = new DOMMatrix(style.transform);
      return { opacity: style.opacity, scale: matrix.a, x: matrix.e, y: matrix.f, duration: style.animationDuration };
    });
    expect(enter.opacity).toBe("0");
    expect(enter.scale).toBeCloseTo(.95);
    expect(enter.duration).toBe("0.15s");
    expect(enter.x).toBe(["left", "inline-start"].includes(side) ? 8 : ["right", "inline-end"].includes(side) ? -8 : 0);
    expect(enter.y).toBe(side === "top" ? 8 : side === "bottom" ? -8 : 0);

    const exit = await tooltip.evaluate((element) => {
      element.removeAttribute("data-open");
      element.setAttribute("data-closed", "");
      const animation = element.getAnimations()[0];
      animation.pause();
      animation.currentTime = 75;
      const style = getComputedStyle(element);
      const matrix = new DOMMatrix(style.transform);
      return { opacity: Number(style.opacity), x: matrix.e, y: matrix.f };
    });
    expect(exit.opacity).toBeGreaterThan(0);
    expect(exit.opacity).toBeLessThan(1);
    expect(exit.x).toBe(0);
    expect(exit.y).toBe(0);
  });
}

test("tooltip states support legacy attributes and ignore explicit false", async ({ page }) => {
  await page.setContent(`<style>:root { --spacing: .25rem; } ${css}</style>
    <div class="codewiki-tooltip">Tooltip</div>`);
  const tooltip = page.locator(".codewiki-tooltip");
  for (const [attribute, value, expected] of [
    ["data-open", "false", "none"], ["data-closed", "false", "none"],
    ["data-open", "true", "tooltip-enter"], ["data-closed", "true", "tooltip-exit"],
    ["data-state", "open", "tooltip-enter"], ["data-state", "delayed-open", "tooltip-enter"],
    ["data-state", "closed", "tooltip-exit"],
  ]) {
    await tooltip.evaluate((element, [name, value]) => {
      for (const attr of ["data-open", "data-closed", "data-state"]) element.removeAttribute(attr);
      element.setAttribute(name, value);
    }, [attribute, value]);
    await expect(tooltip).toHaveCSS("animation-name", expected);
  }
});
