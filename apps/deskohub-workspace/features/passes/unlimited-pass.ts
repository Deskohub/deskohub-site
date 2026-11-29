import type { unlimitedPassSelectionSchema } from "@deskohub/workspace-domain/features/passes/unlimited-pass";

export { unlimitedPassSelectionSchema } from "@deskohub/workspace-domain/features/passes/unlimited-pass";

import { getLastConsumerWithdrawalDate } from "@/features/legal/early-performance";
import type { ReservationBillingSelection } from "@/features/reservation/reservation-billing";
import { currencyCZK } from "@/shared/money/currencies";
import { type Money, sameMoneyUnit } from "@/shared/money/money";
import { type PlainDate, plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedPassDays } from "./pass-offer";

export type UnlimitedPassSelection = typeof unlimitedPassSelectionSchema.Type;

export { isUnlimitedPassRenewalEligible } from "@deskohub/workspace-domain/features/passes/unlimited-pass";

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
