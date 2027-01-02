import { currencyCZK } from "../../shared/money/currencies";
import { type Money, sameMoneyUnit } from "../../shared/money/money";
import type { PlainDate } from "../../shared/utils/temporal";
import type { OrderPaymentState } from "../order/order";
import type { EntryPackSize } from "./pass-offer";

export const passStatuses = [
  "pending_payment",
  "active",
  "depleted",
  "expired",
  "cancelled",
  "withdrawn",
  "void",
] as const;
export type PassStatus = (typeof passStatuses)[number];

/**
 * A pass's status on `date`. Only the calendar tells that an active pass hasn't
 * started or is over, so neither is stored. `validUntil` is exclusive.
 */
export const getPassStatusOn = (
  {
    status,
    validFrom,
    validUntil,
  }: {
    readonly status: PassStatus;
    readonly validFrom: PlainDate;
    readonly validUntil: PlainDate;
  },
  date: PlainDate | Temporal.PlainDate
): PassStatus | "scheduled" => {
  if (status !== "active") return status;
  if (Temporal.PlainDate.compare(validUntil, date) <= 0) return "expired";
  return Temporal.PlainDate.compare(validFrom, date) > 0
    ? "scheduled"
    : "active";
};

/** Whether the order of a pass was paid, or staff granted the pass. */
export const isPassPaidOrGranted = (paymentState: OrderPaymentState) =>
  paymentState === "paid" || paymentState === "complimentary";

export const passEntryClaimStatuses = [
  "reserved",
  "consumed",
  "released",
] as const;
export type PassEntryClaimStatus = (typeof passEntryClaimStatuses)[number];

/** The refund is based on the accepted CZK price after discounts. */
export const getEntryPackWithdrawalRefund = (input: {
  readonly paid: Money;
  readonly size: EntryPackSize;
  readonly unusedEntries: number;
}): Money => {
  const { paid, size, unusedEntries } = input;
  if (
    !sameMoneyUnit(paid, currencyCZK(0)) ||
    !Number.isSafeInteger(paid.value) ||
    paid.value < 0 ||
    !Number.isInteger(unusedEntries) ||
    unusedEntries < 0 ||
    unusedEntries > size
  ) {
    throw new RangeError(
      "Invalid Entry pack withdrawal amount or entry count."
    );
  }
  const wholeKoruna =
    (BigInt(paid.value) * BigInt(unusedEntries)) / (BigInt(size) * 100n);
  return currencyCZK(Number(wholeKoruna * 100n));
};
