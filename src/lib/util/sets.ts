/** Toggle one member in a fresh Set, leaving the original unchanged. */
export function toggleSet<T>(values: ReadonlySet<T>, key: T): Set<T> {
  const next = new Set(values);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}
