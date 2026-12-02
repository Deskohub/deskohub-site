"use client";

import { useSyncExternalStore } from "react";

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";

const subscribeToReducedMotion = (onChange: () => void) => {
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const getReducedMotionSnapshot = () =>
  window.matchMedia(reducedMotionQuery).matches;
const getServerReducedMotionSnapshot = () => false;

/**
 * Whether the visitor asks for reduced motion. It is `false` during server
 * rendering and hydration, then follows the media query, so it can't cause a
 * hydration mismatch.
 */
export const usePrefersReducedMotion = () =>
  useSyncExternalStore(
    subscribeToReducedMotion,
    getReducedMotionSnapshot,
    getServerReducedMotionSnapshot
  );
