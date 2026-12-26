"use client";

import { type ReactNode, useState } from "react";

/**
 * Keeps saying when the PIN shows after a refresh that could not be read. The
 * kept page goes on refreshing itself; any real answer replaces it.
 */
export function KeptUpcomingAccess({
  isUpcoming,
  isReadFailure,
  children,
}: {
  readonly isUpcoming: boolean;
  readonly isReadFailure: boolean;
  readonly children: ReactNode;
}) {
  const [upcoming, setUpcoming] = useState<ReactNode>(null);
  const answer = isUpcoming ? children : null;
  const kept = isReadFailure ? upcoming : answer;
  if (kept !== upcoming) setUpcoming(kept);

  return kept ?? children;
}
