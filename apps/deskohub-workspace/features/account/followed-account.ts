"use client";

import { useLayoutEffect, useState } from "react";
import {
  countAnalyticsAccountChanges,
  getAnalyticsAccountIdentity,
  refreshAnalyticsAccountIdentity,
  subscribeAnalyticsAccountIdentity,
} from "./analytics-identity";
import type { CustomerAccountId } from "./customer-account";

/** Who is signed in, as far as this page has followed it without a gap. */
export type FollowedAccount = {
  /**
   * The verified account. It stays through a repeated session check, and goes
   * once the account changes, begins to, or can't be verified.
   */
  readonly id: CustomerAccountId | undefined;
  /** Another number after a change, or a gap that could have hidden one. */
  readonly period: number;
};

let followed: FollowedAccount = { id: undefined, period: 0 };
let changes = 0;
let stopFollowing: (() => void) | undefined;
const listeners = new Set<() => void>();

const update = (next: FollowedAccount) => {
  if (next.id === followed.id && next.period === followed.period) return;
  followed = next;
  for (const listener of [...listeners]) listener();
};

const follow = () => {
  const identity = getAnalyticsAccountIdentity();
  const latest = countAnalyticsAccountChanges();
  // The page's first settled check counts too, but only tells who it is.
  const isFirstCheck =
    changes === 0 &&
    latest === 1 &&
    (identity.status === "authenticated" || identity.status === "anonymous");
  const isSamePeriod = latest === changes || isFirstCheck;
  changes = latest;
  const period = isSamePeriod ? followed.period : followed.period + 1;
  if (identity.status === "authenticated") {
    update({ id: identity.accountId, period });
  } else if (identity.status !== "pending" || !isSamePeriod) {
    update({ id: undefined, period });
  }
};

// From here on a change can go unnoticed, so the account is verified again.
const endPeriod = () => update({ id: undefined, period: followed.period + 1 });

const subscribe = (listener: () => void) => {
  if (listeners.size === 0) {
    changes = countAnalyticsAccountChanges();
    // A document restored by the browser heard nothing from other tabs.
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      endPeriod();
      void refreshAnalyticsAccountIdentity();
    };
    window.addEventListener("pageshow", handlePageShow);
    const unsubscribe = subscribeAnalyticsAccountIdentity(follow);
    stopFollowing = () => {
      window.removeEventListener("pageshow", handlePageShow);
      unsubscribe();
    };
    follow();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopFollowing?.();
    endPeriod();
  };
};

/** Who is signed in now. Meaningful while `useFollowedAccount` is mounted. */
export const followedAccount = () => followed;

/**
 * Follows who is signed in, through changes here and in other tabs. Next hides
 * a page the customer leaves and shows it again on Back. The layout effect
 * runs before the browser paints, so nothing of an earlier account appears.
 */
export const useFollowedAccount = () => {
  const [account, setAccount] = useState<FollowedAccount>({
    id: undefined,
    period: -1,
  });
  useLayoutEffect(() => {
    const sync = () => setAccount(followed);
    const stop = subscribe(sync);
    sync();
    return () => {
      stop();
      setAccount({ id: undefined, period: -1 });
    };
  }, []);
  return account;
};

/** Whether what was fetched for `sender` may be shown to `current`. */
export const isSameAccount = (
  sender: FollowedAccount,
  current: FollowedAccount
) =>
  current.id !== undefined &&
  (sender.id === undefined
    ? sender.period === current.period
    : sender.id === current.id);

const isUnchangedSince = (sender: FollowedAccount) =>
  sender.period === followed.period || isSameAccount(sender, followed);

/**
 * Calls `run` with whether `sender` is still signed in: at once when that is
 * known, otherwise after the running session check. A check that fails is no
 * sign of a change while the account was followed without a gap.
 */
export const afterAccountCheck = (
  sender: FollowedAccount,
  run: (isUnchanged: boolean) => void
) => {
  const isKnown = () =>
    isUnchangedSince(sender) ||
    followed.id !== undefined ||
    (listeners.size > 0 && getAnalyticsAccountIdentity().status !== "pending");
  if (isKnown()) {
    run(isUnchangedSince(sender));
    return;
  }
  // The check can settle without a change that `followed` would announce.
  let stop: (() => void) | undefined;
  let isDone = false;
  const settle = () => {
    if (isDone || !isKnown()) return;
    isDone = true;
    stop?.();
    run(isUnchangedSince(sender));
  };
  const stopAccount = subscribe(settle);
  const stopIdentity = subscribeAnalyticsAccountIdentity(settle);
  stop = () => {
    stopAccount();
    stopIdentity();
  };
  if (isDone) stop();
  else settle();
};
