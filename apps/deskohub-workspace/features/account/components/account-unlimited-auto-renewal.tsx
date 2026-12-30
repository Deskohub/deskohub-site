"use client";

import Interpolate from "@doist/react-interpolate";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useState } from "react";
import type { AccountUnlimitedAutoRenewal } from "@/features/account/account-unlimited-passes.server";
import {
  isUnlimitedRenewalCardReplacementOrderId,
  unlimitedRenewalCardReplacementOrderParam,
} from "@/features/account/routes";
import { verifyUnlimitedRenewalCardReplacement } from "@/features/account/saved-card-actions";
import { subscriptionActions } from "@/features/account/subscription-actions";
import { readAccountUnlimitedAutoRenewal } from "@/features/account/unlimited-auto-renewal-actions";
import { type Locale, m } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { Button } from "@/shared/components/ui/button";
import { textLink } from "@/shared/components/ui/text-link";
import {
  settleUnclearAction,
  type UnconfirmedChange,
} from "@/shared/utils/settle-unclear-action";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

type RenewalStopReason =
  | "customer"
  | "replaced"
  | "payment-failed"
  | "not-renewed";

function getStoppedCopy({
  reason,
  endsOn,
  paidPeriodEnded,
  locale,
}: {
  readonly reason: RenewalStopReason | undefined;
  readonly endsOn: string | undefined;
  readonly paidPeriodEnded: boolean;
  readonly locale: Locale;
}) {
  if (reason === "payment-failed")
    return m.accountUnlimitedAutoRenewalPaymentFailed({}, { locale });
  if (reason === "not-renewed")
    return m.accountUnlimitedAutoRenewalNotRenewed({}, { locale });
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

/** How an unclear cancellation turned out, once the renewal was read again. */
type SettledCancellation =
  | {
      readonly status: "cancelled";
      readonly reason?: "customer" | "replaced" | undefined;
      readonly failure?: "payment-failed" | "not-renewed" | undefined;
    }
  | { readonly status: "not-stopped" }
  | UnconfirmedChange;

const settleCancellation = async ({
  orderId,
}: Parameters<
  typeof readAccountUnlimitedAutoRenewal
>[0]): Promise<SettledCancellation> => {
  const { data, serverError } = await readAccountUnlimitedAutoRenewal({
    orderId,
  });
  if (data?.status === "cancelled") return data;
  if (data?.status === "pending") return { status: "not-stopped" };
  return { status: "unconfirmed", reason: serverError };
};

/** Renewal copy whose `emailLink` tag writes to support. */
function RenewalSupportCopy({ copy }: { readonly copy: string }) {
  return (
    <Interpolate
      string={copy}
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
  );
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
  const [replacementFeedback, setReplacementFeedback] = useState<
    "confirmed" | "pending" | "cancelled" | "failed" | undefined
  >();
  const [replacementOrderId, setReplacementOrderId] = useState<string>();
  const [replacementError, setReplacementError] = useState<string>();
  const { execute, isPending, result } = useWorkspaceAction(
    settleUnclearAction(subscriptionActions.cancelRenewal, settleCancellation),
    {
      onSuccess: ({ data }) => {
        if (data.status === "cancelled") {
          setConfirming(false);
          router.refresh();
        }
      },
    }
  );
  const replacementCheck = useWorkspaceAction(
    verifyUnlimitedRenewalCardReplacement,
    {
      onSuccess: ({ data }) => {
        if (data.status === "not_found") {
          setReplacementOrderId(undefined);
          return;
        }
        setReplacementFeedback(data.status);
        if (data.status !== "pending") setReplacementOrderId(undefined);
        if (data.status === "confirmed") router.refresh();
      },
      onError: ({ error }) =>
        setReplacementError(
          error.serverError ??
            m.accountUnlimitedAutoRenewalCardReplacementError({}, { locale })
        ),
    }
  );
  const checkReplacement = useEffectEvent((orderId: string) =>
    replacementCheck.execute({ orderId })
  );
  const replacementStart = useWorkspaceAction(subscriptionActions.changeCard, {
    onSuccess: ({ data }) => window.location.assign(data.hostedPage),
    onError: ({ error }) =>
      setReplacementError(
        error.serverError ??
          m.accountUnlimitedAutoRenewalCardReplacementError({}, { locale })
      ),
  });

  const latestCardOrderId =
    autoRenewal.status === "pending"
      ? autoRenewal.latestCardOrderId
      : undefined;
  // The return route passes an order ID, never a success flag. Re-check it
  // through the authenticated action so an edited URL cannot claim success.
  useEffect(() => {
    const url = new URL(window.location.href);
    const orderId = url.searchParams.get(
      unlimitedRenewalCardReplacementOrderParam
    );
    if (
      orderId !== latestCardOrderId ||
      !isUnlimitedRenewalCardReplacementOrderId(orderId)
    ) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      url.searchParams.delete(unlimitedRenewalCardReplacementOrderParam);
      window.history.replaceState(
        null,
        "",
        `${url.pathname}${url.search}${url.hash}`
      );
      setReplacementOrderId(orderId);
      setReplacementError(undefined);
      checkReplacement(orderId);
    });
    return () => cancelAnimationFrame(frame);
  }, [latestCardOrderId]);
  const cancellation =
    result.data?.status === "cancelled" ? result.data : undefined;
  const cancelledInSession = cancellation !== undefined;
  const pendingRenewal =
    autoRenewal.status === "pending" && !cancelledInSession
      ? autoRenewal
      : undefined;
  const loadedStopReason =
    autoRenewal.status === "cancelled"
      ? (autoRenewal.reason ?? autoRenewal.failure)
      : undefined;
  const stopReason = cancellation
    ? ("reason" in cancellation && cancellation.reason) ||
      ("failure" in cancellation && cancellation.failure) ||
      "customer"
    : loadedStopReason;
  const unconfirmedReason =
    result.data?.status === "unconfirmed" ? result.data.reason : undefined;
  const unstoppedCopy =
    result.data &&
    {
      cancelled: undefined,
      unavailable: m.accountUnlimitedAutoRenewalCancelUnavailable,
      "not-stopped": m.accountUnlimitedAutoRenewalNotStopped,
      // A reason brings its own next step, so the copy after it adds only
      // what to do when that doesn't help.
      unconfirmed: unconfirmedReason
        ? m.accountUnlimitedAutoRenewalUnconfirmedAfterReason
        : m.accountUnlimitedAutoRenewalUnconfirmed,
    }[result.data.status]?.({}, { locale });
  const replacementFlowCopy =
    replacementFeedback &&
    {
      confirmed: m.accountUnlimitedAutoRenewalCardReplacementConfirmed,
      pending: m.accountUnlimitedAutoRenewalCardReplacementPending,
      cancelled: m.accountUnlimitedAutoRenewalCardReplacementCancelled,
      failed: m.accountUnlimitedAutoRenewalCardReplacementFailed,
    }[replacementFeedback]({}, { locale });

  return (
    <div className="space-y-3 border-t border-line-muted px-5 py-4 @xl:px-6">
      <h5 className="font-semibold">
        {m.accountUnlimitedAutoRenewalTitle({}, { locale })}
      </h5>
      <div className="space-y-1 text-sm" role="status">
        {pendingRenewal ? (
          <p className="font-semibold">
            {pendingRenewal.inProgress
              ? m.accountUnlimitedAutoRenewalInProgress({}, { locale })
              : m.accountUnlimitedAutoRenewalPlan(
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
        {autoRenewal.status === "cancelled" && autoRenewal.inProgress && (
          <p>{m.accountUnlimitedAutoRenewalStoppedUnderWay({}, { locale })}</p>
        )}
        {replacementFlowCopy && <p>{replacementFlowCopy}</p>}
      </div>
      <div>
        <p className="text-sm text-muted-foreground">
          {m.accountUnlimitedAutoRenewalScope({}, { locale })}
        </p>
        {pendingRenewal && !pendingRenewal.inProgress && hasManualRenewal && (
          <p className="mt-1 text-sm text-muted-foreground">
            {m.accountUnlimitedAutoRenewalManualRenewNote({}, { locale })}
          </p>
        )}
        {pendingRenewal?.canChangeCard && (
          <div className="mt-3 space-y-1">
            <Button
              disabled={replacementStart.isPending}
              onClick={() => {
                setReplacementFeedback(undefined);
                setReplacementError(undefined);
                replacementStart.execute({ orderId });
              }}
              pending={replacementStart.isPending}
              size="sm"
              type="button"
              variant="secondary"
              wrap
            >
              {replacementStart.isPending
                ? m.accountUnlimitedAutoRenewalReplaceCardOpening(
                    {},
                    { locale }
                  )
                : m.accountUnlimitedAutoRenewalReplaceCard({}, { locale })}
            </Button>
            <p className="text-sm text-muted-foreground">
              {m.accountUnlimitedAutoRenewalReplaceCardDescription(
                {},
                { locale }
              )}
            </p>
          </div>
        )}
        {replacementOrderId && (
          <Button
            className="mt-2"
            disabled={replacementCheck.isPending}
            onClick={() => {
              setReplacementError(undefined);
              replacementCheck.execute({ orderId: replacementOrderId });
            }}
            pending={replacementCheck.isPending}
            size="sm"
            type="button"
            variant="ghost"
            wrap
          >
            {replacementCheck.isPending
              ? m.accountUnlimitedAutoRenewalCardReplacementChecking(
                  {},
                  { locale }
                )
              : m.accountUnlimitedAutoRenewalCardReplacementCheck(
                  {},
                  { locale }
                )}
          </Button>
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
            {pendingRenewal.inProgress && (
              <p className="text-sm text-muted-foreground-strong">
                {m.accountUnlimitedAutoRenewalConfirmUnderWay({}, { locale })}
              </p>
            )}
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
          {replacementError}
          {pendingRenewal && !isPending && unstoppedCopy && (
            <>
              {unconfirmedReason && `${unconfirmedReason} `}
              <RenewalSupportCopy copy={unstoppedCopy} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
