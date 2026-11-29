import { Schema } from "effect";
import { currencyCZK } from "../../shared/money/currencies";
import { type Money, sameMoneyUnit } from "../../shared/money/money";
import type { PlainDate } from "../../shared/utils/temporal";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import type { ReservationBillingSelection } from "../accounting/reservation-billing-selection";
import { workspaceProductMonitorOptions } from "../checkout/product-catalog";
import { getLastConsumerWithdrawalDate } from "../legal/early-performance";
import { getCurrentWorkspaceDate } from "../reservation/reservation-date";
import { getWorkspaceAvailabilityRange } from "../reservation/workspace-availability";
import type { PassStatus } from "./pass";
import { unlimitedPassDays } from "./pass-offer";

export const periodFields = { startDate: plainDateStringSchema };

export const unlimitedPassSelectionSchema = Schema.Union([
  Schema.Struct({
    ...periodFields,
    tier: Schema.Literal("open-space"),
    coffee: Schema.Boolean,
  }),
  Schema.Struct({ ...periodFields, tier: Schema.Literal("reserved-desk") }),
  Schema.Struct({
    ...periodFields,
    tier: Schema.Literal("reserved-desk-workstation"),
    monitorOption: Schema.Literals(workspaceProductMonitorOptions),
  }),
]);

export function isUnlimitedPassRenewalEligible(
  pass: { status: PassStatus; validUntil: PlainDate },
  now: Temporal.Instant
) {
  if (
    pass.status !== "active" &&
    pass.status !== "expired" &&
    pass.status !== "cancelled" &&
    pass.status !== "withdrawn"
  )
    return false;

  const today = getCurrentWorkspaceDate(now).toString();
  return (
    Temporal.PlainDate.compare(pass.validUntil, today) >= 0 &&
    Temporal.PlainDate.compare(
      pass.validUntil,
      getWorkspaceAvailabilityRange(today).to
    ) <= 0
  );
}

export type UnlimitedPassSelection = typeof unlimitedPassSelectionSchema.Type;

export const getUnlimitedPassEndDate = (startDate: PlainDate): PlainDate =>
  plainDateStringSchema.make(
    Temporal.PlainDate.from(startDate)
      .add({ days: unlimitedPassDays })
      .toString()
  );

export function unlimitedPassRequiresEarlyStart(
  startDate: PlainDate,
  agreedOn: Temporal.PlainDate,
  purpose: ReservationBillingSelection["purpose"] = "personal"
) {
  return (
    purpose === "personal" &&
    Temporal.PlainDate.compare(
      startDate,
      getLastConsumerWithdrawalDate(agreedOn)
    ) <= 0
  );
}

/** Withdrawal includes the current service date and releases later dates. */
export function getUnlimitedPassWithdrawal(input: {
  readonly startDate: PlainDate;
  readonly withdrawalDate: PlainDate;
  readonly paid: Money;
}) {
  const { startDate, withdrawalDate, paid } = input;
  if (
    !sameMoneyUnit(paid, currencyCZK(0)) ||
    !Number.isSafeInteger(paid.value) ||
    paid.value < 0
  ) {
    throw new RangeError("Invalid Unlimited pass payment amount.");
  }

  const start = Temporal.PlainDate.from(startDate);
  const withdrawnOn = Temporal.PlainDate.from(withdrawalDate);
  const elapsed = start.until(withdrawnOn).days + 1;
  if (elapsed <= 0) return { accessEndsOn: startDate, refund: paid };

  const usedDays = Math.min(elapsed, unlimitedPassDays);
  const wholeKoruna =
    (BigInt(paid.value) * BigInt(unlimitedPassDays - usedDays)) /
    (BigInt(unlimitedPassDays) * 100n);
  return {
    accessEndsOn: plainDateStringSchema.make(
      start.add({ days: usedDays }).toString()
    ),
    refund: currencyCZK(Number(wholeKoruna * 100n)),
  };
}
