import { moneyEquals, sameMoneyUnit } from "../../shared/money/money";
import type { AppliedDiscount } from "./contracts";

/** The share of a minor-unit value, rounded half up to a whole minor unit. */
export const applyBasisPoints = (value: number, basisPoints: number) =>
  Number((BigInt(value) * BigInt(basisPoints) + BigInt(5000)) / BigInt(10_000));

/**
 * Whether an application takes no more than its subtotal, in the subtotal's
 * unit, and leaves exactly the difference.
 */
export const isApplicationArithmeticConsistent = (
  application: AppliedDiscount
) => {
  const { subtotalBefore, amount, subtotalAfter } = application;
  return (
    sameMoneyUnit(subtotalBefore, amount) &&
    subtotalBefore.value >= amount.value &&
    moneyEquals(subtotalAfter, {
      ...subtotalBefore,
      value: subtotalBefore.value - amount.value,
    })
  );
};
