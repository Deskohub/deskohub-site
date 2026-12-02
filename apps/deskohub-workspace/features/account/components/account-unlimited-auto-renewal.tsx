"use client";

import Interpolate from "@doist/react-interpolate";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AccountUnlimitedAutoRenewal } from "@/features/account/account-unlimited-passes.server";
import { cancelAccountUnlimitedAutoRenewal } from "@/features/account/unlimited-auto-renewal-actions";
import { type Locale, m } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { Button } from "@/shared/components/ui/button";
import { textLink } from "@/shared/components/ui/text-link";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

function getStoppedCopy({
  reason,
  endsOn,
  paidPeriodEnded,
  locale,
}: {
  readonly reason: "customer" | "replaced" | undefined;
  readonly endsOn: string | undefined;
  readonly paidPeriodEnded: boolean;
  readonly locale: Locale;
}) {
  if (reason === "replaced") {
    if (!endsOn) {
      return m.accountUnlimitedAutoRenewalReplacedNoDate({}, { locale });
    }
    return paidPeriodEnded
      ? m.accountUnlimitedAutoRenewalReplacedEnded({ date: endsOn }, { locale })
      : m.accountUnlimitedAutoRenewalReplaced({ date: endsOn }, { locale });
  }
  if (!endsOn) {
    return m.accountUnlimitedAutoRenewalStopped({}, { locale });
  }
  return paidPeriodEnded
    ? m.accountUnlimitedAutoRenewalStoppedEnded({ date: endsOn }, { locale })
    : m.accountUnlimitedAutoRenewalStoppedUntil({ date: endsOn }, { locale });
}

export function AccountUnlimitedAutoRenewalControls({
  autoRenewal,
  endsOn,
  hasManualRenewal = false,
  locale,
  orderId,
  paidPeriodEnded = false,
}: {
  readonly autoRenewal: Exclude<
    AccountUnlimitedAutoRenewal,
    { readonly status: "unavailable" }
  >;
  readonly endsOn?: string;
  readonly hasManualRenewal?: boolean;
  readonly locale: Locale;
  readonly orderId: OrderId;
  readonly paidPeriodEnded?: boolean;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const { execute, hasErrored, isPending, result } = useWorkspaceAction(
    cancelAccountUnlimitedAutoRenewal,
    {
      onSuccess: ({ data }) => {
        if (data.status === "cancelled") {
          setConfirming(false);
          router.refresh();
        }
      },
    }
  );
  const cancelledInSession = result.data?.status === "cancelled";
  const pendingRenewal =
    autoRenewal.status === "pending" && !cancelledInSession
      ? autoRenewal
      : undefined;
  const loadedStopReason =
    autoRenewal.status === "cancelled" ? autoRenewal.reason : undefined;
  const stopReason = cancelledInSession ? "customer" : loadedStopReason;
  const permanentlyUnavailable = result.data?.status === "unavailable";

  return (
    <div className="space-y-3 border-t border-line-muted px-5 py-4 @xl:px-6">
      <h5 className="font-semibold">
        {m.accountUnlimitedAutoRenewalTitle({}, { locale })}
      </h5>
      <div className="space-y-1 text-sm" role="status">
        {pendingRenewal ? (
          <p className="font-semibold">
            {m.accountUnlimitedAutoRenewalPlan(
              {
                date: pendingRenewal.nextRenewalOn,
                amount: pendingRenewal.amount,
              },
              { locale }
            )}
          </p>
        ) : (
          <p className="font-semibold">
            {getStoppedCopy({
              reason: stopReason,
              endsOn,
              paidPeriodEnded,
              locale,
            })}
          </p>
        )}
      </div>
      <div>
        <p className="text-sm text-muted-foreground">
          {m.accountUnlimitedAutoRenewalScope({}, { locale })}
        </p>
        {pendingRenewal && hasManualRenewal && (
          <p className="mt-1 text-sm text-muted-foreground">
            {m.accountUnlimitedAutoRenewalManualRenewNote({}, { locale })}
          </p>
        )}
        {pendingRenewal && !confirming && (
          <Button
            className="mt-3"
            onClick={() => setConfirming(true)}
            size="sm"
            type="button"
            variant="secondary"
            wrap
          >
            {m.accountUnlimitedAutoRenewalCancel({}, { locale })}
          </Button>
        )}
        {pendingRenewal && confirming && (
          <div className="mt-3 space-y-2 rounded-xl border border-line-muted bg-surface-muted p-3">
            <p className="text-sm text-muted-foreground-strong">
              {m.accountUnlimitedAutoRenewalConfirmPrompt({}, { locale })}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => execute({ orderId })}
                pending={isPending}
                size="sm"
                type="button"
                variant="secondary"
                wrap
              >
                {m.accountUnlimitedAutoRenewalConfirm({}, { locale })}
              </Button>
              <Button
                disabled={isPending}
                onClick={() => setConfirming(false)}
                size="sm"
                type="button"
                variant="ghost"
                wrap
              >
                {m.accountUnlimitedAutoRenewalKeep({}, { locale })}
              </Button>
            </div>
          </div>
        )}
        <div
          className="text-sm text-account-danger [&:not(:empty)]:mt-2"
          role="alert"
        >
          {pendingRenewal && !isPending && permanentlyUnavailable && (
            <Interpolate
              string={m.accountUnlimitedAutoRenewalCancelUnavailable(
                {},
                { locale }
              )}
              mapping={{
                emailLink: (label) => (
                  <a
                    href={`mailto:${workspaceSiteConstants.contact.infoEmail}`}
                    className={textLink({ tone: "inherit" })}
                  >
                    {label}
                  </a>
                ),
              }}
            />
          )}
          {pendingRenewal &&
            !isPending &&
            !permanentlyUnavailable &&
            hasErrored &&
            (result.serverError ??
              m.accountUnlimitedAutoRenewalError({}, { locale }))}
        </div>
      </div>
    </div>
  );
}
