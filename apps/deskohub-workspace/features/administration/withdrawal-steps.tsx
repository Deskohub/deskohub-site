import type { AdministrationReservationWithdrawalType } from "@deskohub/workspace-admin-api";
import { AlertCircle, CheckCircle2, Clock } from "lucide-react";
import type { Locale } from "@/features/i18n";
import {
  StatusBadge,
  type StatusTone,
} from "@/shared/components/ui/status-badge";
import { cn } from "@/shared/utils";
import { formatAdministrationDateTime } from "./formatters";
import { m } from "./i18n";

type AdministrationWithdrawalStep =
  AdministrationReservationWithdrawalType["steps"][number];

const settlementTone = {
  settled: "positive",
  in_progress: "progress",
  needs_attention: "attention",
} as const satisfies Record<
  AdministrationReservationWithdrawalType["settlement"],
  StatusTone
>;

const settlementLabel = (
  settlement: AdministrationReservationWithdrawalType["settlement"],
  locale: Locale
) =>
  ({
    settled: m.administrationWithdrawalSettled,
    in_progress: m.administrationWithdrawalInProgress,
    needs_attention: m.administrationWithdrawalNeedsAttention,
  })[settlement]({}, { locale });

export const withdrawalStepLabel = (
  step: AdministrationWithdrawalStep["step"],
  locale: Locale
) =>
  ({
    receipt: m.administrationWithdrawalStepReceipt,
    operator_notice: m.administrationWithdrawalStepOperatorNotice,
    contract_cancellation: m.administrationWithdrawalStepCancellation,
  })[step]({}, { locale });

export const withdrawalPragueTime = (value: string, locale: Locale) =>
  m.administrationWithdrawalPragueTime(
    { time: formatAdministrationDateTime(value, locale) },
    { locale }
  );

/** How far a withdrawal's settlement got, whichever contract it ends. */
export function WithdrawalSettlementBadge({
  locale,
  settlement,
}: {
  readonly locale: Locale;
  readonly settlement: AdministrationReservationWithdrawalType["settlement"];
}) {
  return (
    <StatusBadge tone={settlementTone[settlement]}>
      {settlementLabel(settlement, locale)}
    </StatusBadge>
  );
}

/** Each step of a withdrawal's settlement: receipt, staff notice, cancellation. */
export function WithdrawalSteps({
  cancellationLabel,
  locale,
  steps,
}: {
  /** Names the cancellation step for a contract other than a reservation. */
  readonly cancellationLabel?: string;
  readonly locale: Locale;
  readonly steps: readonly AdministrationWithdrawalStep[];
}) {
  return (
    <>
      <h3 className="mt-6 text-xs font-semibold uppercase tracking-[0.12em] text-navy-blue/55">
        {m.administrationWithdrawalSteps({}, { locale })}
      </h3>
      <ol className="mt-2 divide-y divide-navy-blue/10 rounded-lg border border-navy-blue/10">
        {steps.map((step) => (
          <WithdrawalStepRow
            key={step.step}
            label={
              (step.step === "contract_cancellation" && cancellationLabel) ||
              withdrawalStepLabel(step.step, locale)
            }
            locale={locale}
            step={step}
          />
        ))}
      </ol>
    </>
  );
}

const stepProgressIcon = {
  done: { Icon: CheckCircle2, iconClassName: "text-aquamarine-ink" },
  failed: { Icon: AlertCircle, iconClassName: "text-red-700" },
  pending: { Icon: Clock, iconClassName: "text-navy-blue/45" },
} as const satisfies Record<
  AdministrationWithdrawalStep["status"],
  { readonly Icon: typeof Clock; readonly iconClassName: string }
>;

const stepProgressText = (
  step: AdministrationWithdrawalStep,
  locale: Locale
) => {
  if (step.doneAt) {
    return m.administrationWithdrawalStepDone(
      { time: withdrawalPragueTime(step.doneAt, locale) },
      { locale }
    );
  }
  return step.status === "pending"
    ? m.administrationWithdrawalStepPending({}, { locale })
    : m.administrationWithdrawalStepFailed(
        { attempts: step.attempts },
        { locale }
      );
};

function WithdrawalStepRow({
  label,
  locale,
  step,
}: {
  readonly label: string;
  readonly locale: Locale;
  readonly step: AdministrationWithdrawalStep;
}) {
  const progress = step.status;
  const failed = progress === "failed";
  const { Icon, iconClassName } = stepProgressIcon[progress];
  return (
    <li className="flex min-w-0 items-start gap-3 px-4 py-3 text-sm">
      <Icon
        aria-hidden="true"
        className={cn("mt-0.5 size-4 shrink-0", iconClassName)}
      />
      <div className="min-w-0 flex-1">
        <p className="font-semibold">{label}</p>
        <p
          className={cn(
            "mt-0.5",
            failed ? "text-admin-danger-strong" : "text-navy-blue/65"
          )}
        >
          {stepProgressText(step, locale)}
        </p>
        {failed && (
          <p className="mt-1 text-navy-blue/65">
            <span className="font-mono text-xs">{step.failureCode}</span>
            {step.retryAt && (
              <>
                {" · "}
                {m.administrationWithdrawalNextRetry(
                  { time: withdrawalPragueTime(step.retryAt, locale) },
                  { locale }
                )}
              </>
            )}
          </p>
        )}
      </div>
    </li>
  );
}
