"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** A server-rendered button must not offer an action before React can
 * handle its first click. A client-only mount is ready immediately. */
export function useHydrated(): boolean {
  return useSyncExternalStore(subscribe, () => true, () => false);
}
