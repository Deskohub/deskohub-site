"use client";

import { useEffect, useEffectEvent, useState } from "react";
import {
  countAnalyticsAccountChanges,
  getAnalyticsAccountIdentity,
  subscribeAnalyticsAccountIdentity,
} from "./analytics-identity";
import type { CustomerAccountId } from "./customer-account";

/** The account the latest session check verified, if any. */
export const verifiedAccount = (): CustomerAccountId | undefined => {
  const identity = getAnalyticsAccountIdentity();
  return identity.status === "authenticated" ? identity.accountId : undefined;
};

/**
 * The verified account, followed through sign-ins and sign-outs here and in
 * other tabs. Undefined while a session check is pending, so nothing loaded
 * for an account outlives its session.
 */
export const useVerifiedAccount = () => {
  const [account, setAccount] = useState<CustomerAccountId>();
  useEffect(
    () =>
      subscribeAnalyticsAccountIdentity(() => setAccount(verifiedAccount())),
    []
  );
  return account;
};

const isAccountKnown = () => {
  const { status } = getAnalyticsAccountIdentity();
  return status === "authenticated" || status === "anonymous";
};

/**
 * Runs `onChange` when this browser's account changes or begins to, here or
 * in another tab. The first session check only tells who is signed in.
 */
export const useAccountChange = (onChange: () => void) => {
  const handleChange = useEffectEvent(onChange);
  useEffect(() => {
    let known = isAccountKnown();
    let changes = countAnalyticsAccountChanges();
    return subscribeAnalyticsAccountIdentity(() => {
      const latest = countAnalyticsAccountChanges();
      if (known && latest !== changes) handleChange();
      changes = latest;
      known ||= isAccountKnown();
    });
  }, []);
};
