"use client";

import { useLayoutEffect, useState } from "react";
import {
  type AnalyticsAccountIdentity,
  countAnalyticsAccountChanges,
  getAnalyticsAccountIdentity,
  subscribeAnalyticsAccountIdentity,
} from "./analytics-identity";
import type { CustomerAccountId } from "./customer-account";

const pending = { status: "pending" } as const;

/**
 * Who is signed in. Next hides a page the customer leaves and shows it again
 * on Back. The layout effect runs before the browser paints, so nothing of an
 * earlier account appears.
 *
 * Without `isShown` it stays pending, so that a session check doesn't render a
 * page with nothing to show or hide. The account is followed all the same,
 * which keeps `countAnalyticsAccountChanges` right.
 */
export const useAccountIdentity = (
  isShown = true
): AnalyticsAccountIdentity => {
  const [identity, setIdentity] = useState<AnalyticsAccountIdentity>(pending);
  useLayoutEffect(() => {
    const sync = () => {
      if (isShown) setIdentity(getAnalyticsAccountIdentity());
    };
    const stop = subscribeAnalyticsAccountIdentity(sync);
    sync();
    return () => {
      stop();
      setIdentity(pending);
    };
  }, [isShown]);
  return identity;
};

/** An answer, as far as it matters who may follow it. */
type AnswerForAccount = {
  /**
   * The account the server authenticated the request as. Absent from an older
   * backend, whose answer only a sign-out or an account change holds back.
   */
  readonly accountId: CustomerAccountId | undefined;
  /** `countAnalyticsAccountChanges` as the request was sent. */
  readonly changes: number;
};

/** Whether the answer's account is here; `undefined` while a check decides. */
const isForCurrentAccount = ({ accountId, changes }: AnswerForAccount) => {
  const identity = getAnalyticsAccountIdentity();
  if (identity.status === "authenticated") {
    return accountId === undefined || identity.accountId === accountId;
  }
  if (identity.status === "anonymous") return false;
  // Nobody is verified, but without a sign of somebody else the customer goes
  // on at once: what they booked is held and must not get lost.
  if (countAnalyticsAccountChanges() === changes) return true;
  return identity.status === "pending" ? undefined : false;
};

/**
 * Calls `run` with whether the page may follow the answer: at once, or after
 * the running session check when the account changed since the request.
 */
export const afterAccountCheck = (
  answer: AnswerForAccount,
  run: (isForCurrentAccount: boolean) => void
) => {
  let stop: (() => void) | undefined;
  let isDone = false;
  const settle = () => {
    if (isDone) return;
    const decision = isForCurrentAccount(answer);
    if (decision === undefined) return;
    isDone = true;
    stop?.();
    run(decision);
  };
  settle();
  if (isDone) return;
  stop = subscribeAnalyticsAccountIdentity(settle);
  if (isDone) stop();
};
