"use client";

import { useEffect, useEffectEvent } from "react";
import { subscribeAnalyticsAccountIdentity } from "@/features/account/analytics-identity";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { verifiedAccount } from "@/features/account/verified-account";
import { visitorConsent } from "@/features/cookie-consent/visitor-consent";
import { recordDeviceAnalyticsConsent } from "@/features/legal/actions";
import { expectAccountDecision } from "@/features/legal/device-account-decision";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

// The device's saved analytics choice; none before the visitor answers the
// banner under its current revision.
const savedAnalyticsChoice = (): boolean | undefined =>
  visitorConsent.hasChoice() ? visitorConsent.accepts("analytics") : undefined;

/**
 * Records this device's analytics consent choice on the signed-in account:
 * it mirrors the saved choice once per page for each account the session
 * verifies, and records each banner save in this tab that answers or changes
 * the analytics choice while signed in. A save about another cookie category
 * records nothing: the cookie may still accept analytics while the account's
 * withdrawal is being saved, and recording it would grant them again. The
 * server decides what the ledger keeps; nothing here is visible. When the
 * account withdrew after the device's choice, as from another device, the
 * device declines analytics too, unless its choice changed meanwhile.
 */
export function AccountAnalyticsConsentMirror() {
  const hydration = useWorkspaceAction(recordDeviceAnalyticsConsent, {});
  const bannerSave = useWorkspaceAction(recordDeviceAnalyticsConsent, {});

  const mirrorSavedChoice = useEffectEvent((accountId: CustomerAccountId) => {
    const applyToDevice = expectAccountDecision();
    void hydration.executeAsync({ occasion: "hydration" }).then(
      (result) => {
        const withdrawnAt = result?.data;
        if (!withdrawnAt) return;
        applyToDevice({
          accountId,
          analytics: false,
          decidedAt: withdrawnAt,
          change: "account",
        });
      },
      // A failed mirror leaves the device as it is.
      () => undefined
    );
  });
  const recordBannerSave = useEffectEvent(() =>
    bannerSave.execute({ occasion: "banner_save" })
  );

  useEffect(() => {
    let mirroredAccount: CustomerAccountId | undefined;
    let savedConsent = visitorConsent.saveMark();
    let savedAnalytics = savedAnalyticsChoice();

    const followIdentity = () => {
      const accountId = verifiedAccount();
      if (accountId === mirroredAccount) return;
      mirroredAccount = accountId;
      if (accountId !== undefined && savedConsent !== "") {
        mirrorSavedChoice(accountId);
      }
    };

    // The banner also announces the saved consent on every page load, which
    // leaves the cookie unchanged; only a save in this tab rewrites it.
    const followConsent = visitorConsent.subscribe((change) => {
      const current = visitorConsent.saveMark();
      const analytics = savedAnalyticsChoice();
      const chosenHere =
        change === "local" &&
        current !== savedConsent &&
        analytics !== undefined &&
        analytics !== savedAnalytics;
      savedConsent = current;
      savedAnalytics = analytics;
      if (chosenHere && verifiedAccount() !== undefined) recordBannerSave();
    });
    const stopFollowingIdentity =
      subscribeAnalyticsAccountIdentity(followIdentity);
    followIdentity();

    return () => {
      stopFollowingIdentity();
      followConsent();
    };
  }, []);

  return null;
}
