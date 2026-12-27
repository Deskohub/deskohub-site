import type {
  AdministrationReservationWithdrawalType,
  AdministrationWorkspaceReservationIdType,
} from "@deskohub/workspace-admin-api";
import { type Locale, m as reservationMessages } from "@/features/i18n";
import { formatMoney } from "@/shared/money/money";
import { cn } from "@/shared/utils";
import type { AdministrationCustomer } from "./customer-identity";
import { m } from "./i18n";
import { ReservationWithdrawalRetry } from "./reservation-withdrawal-retry";
import {
  WithdrawalSettlementBadge,
  WithdrawalSteps,
  withdrawalPragueTime,
  withdrawalStepLabel,
} from "./withdrawal-steps";

/**
 * A customer's online withdrawal from the reservation: when, who, what is
 * owed, and how its settlement runs (receipt, staff notice, cancellation).
 * Failing steps lead, with a way to run the settlement again.
 */
export function ReservationWithdrawalSection({
  customer,
  locale,
  reservationId,
  withdrawal,
}: {
  readonly customer: AdministrationCustomer | null;
  readonly locale: Locale;
  readonly reservationId: AdministrationWorkspaceReservationIdType;
  readonly withdrawal: AdministrationReservationWithdrawalType;
}) {
  const failing = withdrawal.steps.filter((step) => step.status === "failed");
  const kept = {
    ...withdrawal.paidAmount,
    value: withdrawal.paidAmount.value - withdrawal.refundAmount.value,
  };
  const basis = withdrawal.refundBasis;

  return (
    <section
      aria-labelledby="withdrawal-heading"
      className={cn(
        "rounded-xl border bg-white p-5 sm:p-6",
        failing.length > 0 ? "border-danger-muted" : "border-navy-blue/10"
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl" id="withdrawal-heading">
          {m.administrationWithdrawalHeading({}, { locale })}
        </h2>
        <WithdrawalSettlementBadge
          locale={locale}
          settlement={withdrawal.settlement}
        />
      </div>

      <ReservationWithdrawalRetry locale={locale} reservationId={reservationId}>
        {failing.length > 0 && (
          <>
            <p className="font-semibold">
              {m.administrationWithdrawalFailingTitle(
                {
                  steps: failing
                    .map((step) => withdrawalStepLabel(step.step, locale))
                    .join(", "),
                },
                { locale }
              )}
            </p>
            <p className="mt-1">
              {m.administrationWithdrawalFailingBody({}, { locale })}
            </p>
          </>
        )}
      </ReservationWithdrawalRetry>

      <dl className="mt-5 grid gap-x-6 gap-y-4 sm:grid-cols-3">
        <div className="min-w-0">
          <dt className="text-xs font-semibold uppercase tracking-[0.12em] text-navy-blue/55">
            {m.administrationWithdrawalSubmitted({}, { locale })}
          </dt>
          <dd className="mt-1 font-semibold">
            {withdrawalPragueTime(withdrawal.submittedAt, locale)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs font-semibold uppercase tracking-[0.12em] text-navy-blue/55">
            {m.administrationWithdrawalCustomer({}, { locale })}
          </dt>
          <dd className="mt-1 min-w-0">
            <span className="block font-semibold">
              {customer?.hasName
                ? customer.displayName
                : m.administrationWithdrawalNoName({}, { locale })}
            </span>
            {customer?.email && (
              <span className="block break-all text-sm text-navy-blue/65">
                {customer.email}
              </span>
            )}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs font-semibold uppercase tracking-[0.12em] text-navy-blue/55">
            {m.administrationWithdrawalRefund({}, { locale })}
          </dt>
          <dd className="mt-1">
            {basis.kind === "partial" ? (
              <dl className="grid gap-1 text-sm tabular-nums">
                <div className="flex justify-between gap-4">
                  <dt>{m.administrationWithdrawalPaid({}, { locale })}</dt>
                  <dd>{formatMoney(withdrawal.paidAmount, locale)}</dd>
                </div>
                <div className="flex justify-between gap-4 text-navy-blue/60">
                  <dt>
                    {(basis.unit === "hour"
                      ? reservationMessages.withdrawalStartedHours
                      : reservationMessages.withdrawalStartedDays)(
                      {
                        started: basis.total - basis.unstarted,
                        total: basis.total,
                      },
                      { locale }
                    )}
                  </dt>
                  <dd>−{formatMoney(kept, locale)}</dd>
                </div>
                <div className="flex justify-between gap-4 border-t border-navy-blue/10 pt-1 font-semibold">
                  <dt>{m.administrationWithdrawalRefund({}, { locale })}</dt>
                  <dd>{formatMoney(withdrawal.refundAmount, locale)}</dd>
                </div>
              </dl>
            ) : (
              <span className="font-semibold tabular-nums">
                {formatMoney(withdrawal.refundAmount, locale)}
              </span>
            )}
          </dd>
        </div>
      </dl>

      <WithdrawalSteps locale={locale} steps={withdrawal.steps} />
    </section>
  );
}
