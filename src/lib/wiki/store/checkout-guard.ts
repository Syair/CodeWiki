import { AsyncLocalStorage } from "node:async_hooks";

// An app request can outlive its binding while waiting for an Agent or a
// lease. Carry the resolver across both waits without making the store
// depend on HTTP or the registry. CLI and MCP targets are already explicit.
type Guard = { verify?: () => Promise<void>; read?: boolean };
const guards = new AsyncLocalStorage<Guard>();

export function withCheckoutGuard<T>(fn: () => Promise<T>): Promise<T> {
  return guards.run({}, async () => {
    const result = await fn();
    // Refuse a read if the binding moved while it was being assembled.
    // A completed write must never be reported as having failed here.
    if (guards.getStore()?.read) await verifyCheckout();
    return result;
  });
}

export function pinCheckout(verify: () => Promise<void>, read: boolean): void {
  const guard = guards.getStore();
  if (guard) Object.assign(guard, { verify, read });
}

export async function verifyCheckout(): Promise<void> {
  await guards.getStore()?.verify?.();
}
