"use client";

import {
  countAnalyticsAccountChanges,
  getAnalyticsAccountIdentity,
} from "@/features/account/analytics-identity";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { visitorConsent } from "@/features/cookie-consent/visitor-consent";

/** An analytics decision the server confirmed for `accountId`. */
type ConfirmedAccountDecision = Parameters<
  typeof visitorConsent.applyAccountDecision
>[0] & { readonly accountId: CustomerAccountId };

/** The account the latest session check verified, if any. */
export const verifiedAccount = (): CustomerAccountId | undefined => {
  const identity = getAnalyticsAccountIdentity();
  return identity.status === "authenticated" ? identity.accountId : undefined;
};

/**
 * Call it as a request that may answer with an account's analytics decision
 * is sent. The returned function applies the confirmed decision to this
 * device, unless something newer than the request outranks it.
 *
 * The server has already verified the account, so a session check that is
 * pending or failed never holds a decision back; only an account change
 * since the request does. The visitor's own withdrawal goes further: it
 * yields only when the visitor newly accepted analytics in this tab since, or
 * another account was verified since. An account grant that was still on its
 * way, or a new choice about another cookie category, never keeps analytics
 * on.
 */
export const expectAccountDecision = () => {
  const savedChoice = visitorConsent.saveMark();
  const deviceAccepted = visitorConsent.accepts("analytics");
  const accountChanges = countAnalyticsAccountChanges();

  const isOutranked = ({
    accountId,
    analytics,
    change,
  }: ConfirmedAccountDecision): boolean => {
    const identity = getAnalyticsAccountIdentity();
    const accountChanged = countAnalyticsAccountChanges() !== accountChanges;
    const otherAccount =
      identity.status === "authenticated" && identity.accountId !== accountId;

    if (change === "preference" && !analytics) {
      return (
        (!deviceAccepted && visitorConsent.choseHereSince(savedChoice)) ||
        (otherAccount && accountChanged)
      );
    }
    if (visitorConsent.saveMark() !== savedChoice || otherAccount) return true;
    if (identity.status === "authenticated") return false;
    return identity.status === "anonymous" || accountChanged;
  };

  return (decision: ConfirmedAccountDecision): void => {
    if (isOutranked(decision)) return;
    const { analytics, decidedAt, change } = decision;
    visitorConsent.applyAccountDecision({ analytics, decidedAt, change });
  };
};
