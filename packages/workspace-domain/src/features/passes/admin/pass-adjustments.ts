import type { Money } from "../../../shared/money/money";
import {
  type PlainDate,
  plainDateStringSchema,
} from "../../../shared/utils/temporal";
import { getEntryPackWithdrawalRefund } from "../pass";
import { type EntryPackSize, unlimitedPassDays } from "../pass-offer";
import { getUnlimitedPassWithdrawal } from "../unlimited-pass";

const daysBetween = (start: PlainDate, end: PlainDate) =>
  Temporal.PlainDate.from(start).until(end).days;

/** Operator forms show the final service date. Pass periods use an exclusive end. */
export const passValidityEnd = (lastDay: PlainDate) =>
  plainDateStringSchema.make(
    Temporal.PlainDate.from(lastDay).add({ days: 1 }).toString()
  );

export const remainingPassRefundValue = (
  paid: number,
  target: number,
  refunded: number
) => Math.max(0, paid - Math.max(target, refunded));

export type PassRefundCredit = {
  readonly from: PlainDate;
  readonly until: PlainDate;
  readonly value: number;
};

export function getPassShorteningRefund(input: {
  readonly product: "entry-pack" | "unlimited";
  readonly paid: Money;
  readonly validFrom: PlainDate;
  readonly validUntil: PlainDate;
  readonly newValidUntil: PlainDate;
  readonly credits?: readonly PassRefundCredit[];
  /** Refunds on the payment that no earlier shortening accounts for. */
  readonly unassignedRefund?: number;
}): number {
  const removedDays = daysBetween(input.newValidUntil, input.validUntil);
  const totalDays =
    input.product === "unlimited"
      ? unlimitedPassDays
      : daysBetween(input.validFrom, input.validUntil);
  if (removedDays <= 0 || totalDays <= 0) return 0;
  const wholeKoruna =
    (BigInt(input.paid.value) * BigInt(Math.min(removedDays, totalDays))) /
    (BigInt(totalDays) * 100n);
  const prior = (input.credits ?? []).reduce((total, credit) => {
    const from =
      credit.from > input.newValidUntil ? credit.from : input.newValidUntil;
    const until =
      credit.until < input.validUntil ? credit.until : input.validUntil;
    if (from >= until) return total;
    return (
      total +
      Math.floor(
        (credit.value * daysBetween(from, until)) /
          daysBetween(credit.from, credit.until)
      )
    );
  }, input.unassignedRefund ?? 0);
  return Math.max(0, Number(wholeKoruna * 100n) - prior);
}

/**
 * Splits what was refunded on the payment between the pass's earlier
 * shortenings, given oldest first, and what none of them accounts for.
 *
 * A refund made directly in Nexi lowers each shortening's suggestion until it is
 * used up. Whatever a shortening's saved refund left of its share came out of
 * that direct refund, so the next shortening must not subtract it again.
 */
export function attributePassRefunds(input: {
  readonly product: "entry-pack" | "unlimited";
  readonly paid: Money;
  readonly validFrom: PlainDate;
  readonly refunded: number;
  readonly shortenings: readonly PassRefundCredit[];
}): {
  readonly refundCredits: readonly PassRefundCredit[];
  readonly unassignedRefund: number;
} {
  const refundCredits: PassRefundCredit[] = [];
  let unassignedRefund = Math.max(
    0,
    input.refunded -
      input.shortenings.reduce((total, { value }) => total + value, 0)
  );
  for (const shortening of input.shortenings) {
    const share = getPassShorteningRefund({
      product: input.product,
      paid: input.paid,
      validFrom: input.validFrom,
      validUntil: shortening.until,
      newValidUntil: shortening.from,
      credits: refundCredits,
    });
    const absorbed = Math.min(
      unassignedRefund,
      Math.max(0, share - shortening.value)
    );
    unassignedRefund -= absorbed;
    refundCredits.push({ ...shortening, value: shortening.value + absorbed });
  }
  return { refundCredits, unassignedRefund };
}

type PassCancellationTerms = {
  readonly paid: Money;
  readonly today: PlainDate;
} & (
  | {
      readonly product: "entry-pack";
      readonly entryCount: EntryPackSize;
      readonly unusedEntries: number;
    }
  | { readonly product: "unlimited"; readonly validFrom: PlainDate }
);

export function getPassCancellationRefund(
  terms: PassCancellationTerms
): number {
  if (terms.product === "entry-pack") {
    return getEntryPackWithdrawalRefund({
      paid: terms.paid,
      size: terms.entryCount,
      unusedEntries: terms.unusedEntries,
    }).value;
  }
  return getUnlimitedPassWithdrawal({
    startDate: terms.validFrom,
    withdrawalDate: terms.today,
    paid: terms.paid,
  }).refund.value;
}
