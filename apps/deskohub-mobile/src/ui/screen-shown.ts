import {
  createContext,
  useContext,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";

/** Native modals can appear above the launch overlay even when routes are hidden. */
export const ScreenCovered = createContext(false);

let shown = 0;
const listeners = new Set<() => void>();

const change = (by: 1 | -1) => {
  shown += by;
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Marks the screen that renders it as drawn while it is mounted. Every
 * screen frame renders one, such as `ScrollScreen`. A route that still
 * loads its code, picks where to go or redirects draws no frame, so it
 * marks nothing.
 */
export function ScreenShown(): null {
  const covered = useContext(ScreenCovered);
  // Before paint, so what waits for the screen can show in the same frame.
  useLayoutEffect(() => {
    if (covered) return;
    change(1);
    return () => change(-1);
  }, [covered]);
  return null;
}

const screenShown = () => shown > 0;
const noScreenShown = () => false;

/** Whether any screen is drawn, for what must not show before one. */
export const useScreenShown = (): boolean =>
  useSyncExternalStore(subscribe, screenShown, noScreenShown);
