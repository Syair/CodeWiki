/**
 * The reader's theme choice, written once for the three places that apply it:
 * the toggle, which tracks every change, and the no-flash boot script the root
 * layout and the global error page inline, which applies it before first
 * paint. Plain values only, so a server component can inline the script.
 */

export type Theme = "light" | "dark" | "system";

/** The localStorage key an explicit Light/Dark choice persists under. */
export const THEME_STORAGE_KEY = "theme";

/** Whether `theme` resolves to the dark class, given the OS preference. */
export function resolvesDark(theme: Theme, prefersDark: boolean): boolean {
  return theme === "dark" || (theme === "system" && prefersDark);
}

/**
 * The boot script: `resolvesDark` over the stored choice, before paint. An
 * absent choice is "system"; storage that throws leaves the light default.
 */
export const THEME_BOOT_SCRIPT =
  `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});` +
  `if(t==='dark'||((!t||t==='system')&&matchMedia('(prefers-color-scheme: dark)').matches))` +
  `document.documentElement.classList.add('dark');}catch(e){}})();`;
