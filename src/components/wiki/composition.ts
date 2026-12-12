/** Some browsers end composition just before the committing keydown and
 * still identify that key as IME-processed (229). */
export function composing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}
