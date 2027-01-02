"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/**
 * Whether React runs the page already. False in the server's HTML and until
 * it starts, when a browser still submits forms by itself.
 */
export const useHydrated = () =>
  useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
