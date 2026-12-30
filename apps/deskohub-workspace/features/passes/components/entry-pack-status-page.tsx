import type { EntryPackStatus } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-status";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Check, CircleAlert, Clock, Undo2 } from "lucide-react";
import Link from "next/link";
import { CheckoutFlowLayout } from "@/features/checkout/components/checkout-flow-layout";
import { type Locale, m } from "@/features/i18n";
import { WithdrawalLink } from "@/features/withdrawal/components/withdrawal-link";
import type { ContractWithdrawalEntry } from "@/features/withdrawal/withdrawal-read-model";
import { RouteAutoRefresh } from "@/shared/components/route-auto-refresh";
import { Button } from "@/shared/components/ui/button";
import { formatMoney } from "@/shared/money/money";
import { workspaceSiteConstants } from "@/shared/utils";
import {
  formatInstantDateTime,
  formatPlainDate,
  formatPlainDateRange,
} from "@/shared/utils/date-time-format";
import { getEntryPackDetailsPath } from "../entry-pack-checkout";
import { getEntryPackLastUsableDate } from "../pass-offer";
import { getPassTierName } from "../pass-offer.i18n";
import { getUnlimitedAccessPath } from "../routes";

type OrderStatus = Exclude<
  EntryPackStatus,
  { status: "not_found" | "sign_in" }
>;

const statusTitles = {
  paid: m.entryPackStatusPaidTitle,
  granted: m.passStatusGrantedTitle,
  grant_cancelled: m.passStatusGrantCancelledTitle,
  pending: m.checkoutStatusPendingTitle,
  checking: m.checkoutStatusPaymentPendingDelayedTitle,
  not_started: m.entryPackStatusNotStartedTitle,
  cancelled: m.checkoutStatusCancelledTitle,
  expired: m.checkoutStatusExpiredTitle,
  failed: m.checkoutStatusPaymentFailedTitle,
  refund_required: m.entryPackStatusRefundPendingTitle,
  refunded: m.entryPackStatusRefundedTitle,
  partially_refunded: m.entryPackStatusPartiallyRefundedTitle,
};

const statusIcons = {
  paid: Check,
  granted: Check,
  grant_cancelled: CircleAlert,
  pending: Clock,
  checking: Clock,
  not_started: Clock,
  cancelled: CircleAlert,
  expired: CircleAlert,
  failed: CircleAlert,
  refund_required: CircleAlert,
  refunded: Check,
  partially_refunded: Check,
};

export function EntryPackStatusPage({
  allowPurchaseContinuation,
  locale,
  status,
  presentation,
  today = getCurrentWorkspaceDate(Temporal.Now.instant()),
  withdrawal,
}: {
  readonly allowPurchaseContinuation: boolean;
  readonly locale: Locale;
  readonly status: OrderStatus;
  readonly presentation: "page" | "modal";
  readonly today?: PlainDate | Temporal.PlainDate;
  readonly withdrawal?: ContractWithdrawalEntry;
}) {
  const withdrawn = withdrawal?.status === "withdrawn" ? withdrawal : undefined;
  const isPaid = status.status === "paid" && !withdrawn;
  const isGrant =
    status.status === "granted" || status.status === "grant_cancelled";
  const unlimited = status.entryCount === null;
  const isPending = status.status === "pending";
  const isFutureStart =
    (isPaid || isGrant) &&
    Temporal.PlainDate.compare(
      Temporal.PlainDate.from(today),
      Temporal.PlainDate.from(status.validFrom)
    ) < 0;
  const activeAutoRenewal =
    isPaid && !status.gift ? status.autoRenewal : undefined;
  const retryPath =
    allowPurchaseContinuation && "retryPath" in status
      ? status.retryPath
      : undefined;
  const draftPath = (() => {
    if (!allowPurchaseContinuation || status.status !== "not_started") return;
    return status.entryCount === null
      ? `/${locale}/passes/unlimited?order=${status.orderId}&step=details`
      : getEntryPackDetailsPath(
          locale,
          { kind: "entry-pack", tier: status.tier, size: status.entryCount },
          status.orderId
        );
  })();
  const showWithdrawalTitle =
    withdrawn !== undefined &&
    (status.status === "paid" ||
      status.status === "cancelled" ||
      status.status === "refund_required");
  const Icon = showWithdrawalTitle ? Undo2 : statusIcons[status.status];
  const paymentTitle =
    unlimited && isPaid
      ? m.unlimitedPassStatusPaidTitle
      : statusTitles[status.status];
  const title = (
    showWithdrawalTitle ? m.withdrawalReceivedTitle : paymentTitle
  )({}, { locale });
  const lead = (() => {
    switch (status.status) {
      case "paid":
        return isPaid && status.gift
          ? {
              not_sent: m.entryPackStatusGiftInvitationNotSent,
              pending: m.entryPackStatusGiftInvitationPending,
              sent: m.entryPackStatusGiftInvitationSent,
              failed: m.entryPackStatusGiftInvitationFailed,
            }[status.invitation]({}, { locale })
          : undefined;
      case "pending":
        return m.entryPackStatusPendingLead({}, { locale });
      case "checking":
        return m.entryPackStatusCheckingLead({}, { locale });
      case "refund_required":
        return status.lateCapture
          ? m.entryPackStatusRefundLead({}, { locale })
          : undefined;
      case "refunded":
        return m.entryPackStatusRefundedLead({}, { locale });
      case "partially_refunded":
        return m.entryPackStatusPartiallyRefundedLead(
          { amount: formatMoney(status.refunded, locale) },
          { locale }
        );
      default:
        return retryPath
          ? m.checkoutPaymentRetryFailedBanner({}, { locale })
          : undefined;
    }
  })();
  const content = (
    <div
      className={
        presentation === "modal"
          ? "bg-white p-6 text-navy-blue sm:p-10"
          : "rounded-admin-panel border border-white/55 bg-white/94 p-6 text-navy-blue shadow-panel-float backdrop-blur-sm sm:p-10"
      }
      data-entry-pack-status={status.status}
    >
      <RouteAutoRefresh
        enabled={
          isPending ||
          status.status === "checking" ||
          ("paymentPageOpen" in status && status.paymentPageOpen === true)
        }
      />
      <output className="sr-only" aria-live="polite" aria-atomic>
        {title}
      </output>
      <div className="flex flex-col gap-6 sm:flex-row sm:items-start">
        <div className="flex size-16 shrink-0 items-center justify-center rounded-2xl bg-navy-blue/5">
          <Icon aria-hidden="true" className="size-8" />
        </div>
        <div className="min-w-0">
          <h1 className="text-balance text-4xl leading-none sm:text-5xl">
            {title}
          </h1>
          {lead && (
            <p className="mt-4 text-lg leading-8 text-navy-blue/70">{lead}</p>
          )}
          {withdrawn &&
            (!showWithdrawalTitle || withdrawn.refundAmount.value > 0) && (
              <p className="mt-2 text-navy-blue/70">
                {showWithdrawalTitle
                  ? `${m.passStatusWithdrawalRefund(
                      { amount: formatMoney(withdrawn.refundAmount, locale) },
                      { locale }
                    )} ${m.passWithdrawalRefundNote({}, { locale })}`
                  : m.withdrawalReceivedTitle({}, { locale })}
              </p>
            )}
          {isPaid && status.gift && (
            <p className="mt-2 text-navy-blue/70">
              {status.claimed
                ? m.accountPassGiftClaimed({}, { locale })
                : m.accountPassGiftNotClaimed({}, { locale })}
            </p>
          )}
          {status.status === "partially_refunded" && status.refundPending && (
            <p className="mt-2 text-navy-blue/70">
              {m.entryPackStatusAdditionalRefundLead({}, { locale })}
            </p>
          )}
        </div>
      </div>
      <div className="mt-8 rounded-2xl border border-navy-blue/10 bg-navy-blue/3 p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-xl font-semibold">
            {unlimited
              ? m.passUnlimited({}, { locale })
              : m.passEntryPack({}, { locale })}
          </h2>
          {withdrawal?.status === "offered" && (
            <WithdrawalLink
              className="underline"
              contract={{
                kind: unlimited ? "unlimited-pass" : "entry-pack",
                orderId: status.orderId,
              }}
              locale={locale}
              reference={status.orderId}
            />
          )}
        </div>
        <p className="mt-1 text-navy-blue/70">
          {getPassTierName(status.tier, locale)}
          {status.entryCount !== null &&
            ` · ${m.passEntryCount({ count: status.entryCount }, { locale })}`}
        </p>
        {(isPaid || isGrant) && status.validFrom < status.validUntil && (
          <p className="mt-1 text-sm text-navy-blue/70">
            {m.passEmailValid(
              {
                dates: formatPlainDateRange({
                  locale,
                  start: Temporal.PlainDate.from(status.validFrom),
                  end: getEntryPackLastUsableDate(status.validUntil),
                }),
              },
              { locale }
            )}
          </p>
        )}
        <dl className="mt-5 grid gap-4 border-t border-navy-blue/10 pt-4 sm:grid-cols-2">
          <div>
            <dt className="text-sm text-navy-blue/70">
              {m.checkoutSummarySectionOrder({}, { locale })}
            </dt>
            <dd className="break-all text-sm">{status.orderId}</dd>
          </div>
          {isPaid && status.gift && status.maskedHolderEmail && (
            <div>
              <dt className="text-sm text-navy-blue/70">
                {m.passEmailFor({}, { locale })}
              </dt>
              <dd className="break-all text-sm">{status.maskedHolderEmail}</dd>
            </div>
          )}
          {isPaid && (
            <div>
              <dt className="text-sm text-navy-blue/70">
                {m.passEmailPaidOn({}, { locale })}
              </dt>
              <dd className="text-sm">
                {formatInstantDateTime({
                  instant: status.paidAt,
                  locale,
                  timeZone: workspaceSiteConstants.location.timeZone,
                })}
              </dd>
            </div>
          )}
        </dl>
        {activeAutoRenewal && (
          <div className="mt-5 space-y-2 border-t border-navy-blue/10 pt-4">
            <h3 className="text-sm font-semibold">
              {m.accountUnlimitedAutoRenewalTitle({}, { locale })}
            </h3>
            <p className="text-sm text-navy-blue/80">
              {m.accountUnlimitedAutoRenewalPlan(
                {
                  date: formatPlainDate({
                    date: Temporal.PlainDate.from(
                      activeAutoRenewal.nextRenewalOn
                    ),
                    locale,
                  }),
                  amount: formatMoney(activeAutoRenewal.amount, locale),
                },
                { locale }
              )}
            </p>
            <p className="text-sm">
              <Link
                className="font-medium underline underline-offset-4"
                href={`/${locale}/account/passes`}
                prefetch={false}
              >
                {m.unlimitedPassStatusManageAutoRenewal({}, { locale })}
              </Link>
            </p>
          </div>
        )}
      </div>
      <div className="mt-8 flex flex-wrap gap-3">
        {((isPaid && unlimited && !status.gift) ||
          (isGrant && status.canOpenAccess)) && (
          <Button asChild size="lg">
            <Link
              href={getUnlimitedAccessPath(locale, status.orderId)}
              prefetch={false}
            >
              {(isFutureStart
                ? m.unlimitedPassViewDetails
                : m.unlimitedPassOpenAccess)({}, { locale })}
            </Link>
          </Button>
        )}
        {isPending && status.paymentPage && (
          <Button asChild size="lg">
            <a href={status.paymentPage}>
              {m.checkoutStatusOpenPaymentPage({}, { locale })}
            </a>
          </Button>
        )}
        {retryPath && (
          <Button asChild size="lg">
            <a href={retryPath}>{m.checkoutStatusTryAgain({}, { locale })}</a>
          </Button>
        )}
        {draftPath && (
          <Button asChild size="lg">
            <a href={draftPath}>{m.checkoutContinueButton({}, { locale })}</a>
          </Button>
        )}
        <Button asChild size="lg" variant="secondary">
          <Link href={`/${locale}`} prefetch={false}>
            {m.checkoutStatusBackHome({}, { locale })}
          </Link>
        </Button>
      </div>
    </div>
  );
  return presentation === "modal" ? (
    content
  ) : (
    <CheckoutFlowLayout activeStepKey="complete" locale={locale} steps={false}>
      {content}
    </CheckoutFlowLayout>
  );
}
