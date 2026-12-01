import {
  getTableBaseAmount,
  getTableUsageAmount,
} from "@/features/checkout/table-product-catalog";
import { type Money, moneyWithValue } from "@/shared/money/money";

const minutesPerHour = 60;

/** What a Team Table of `seats` costs for a one-hour booking. */
export const getTableFirstHourAmount = (seats: number): Money => {
  const base = getTableBaseAmount(seats);
  return moneyWithValue(
    base.value + getTableUsageAmount(seats, minutesPerHour).value,
    base
  );
};

/** What each hour after the first adds for a Team Table of `seats`. */
export const getTableFollowingHourAmount = (seats: number): Money =>
  getTableUsageAmount(seats, minutesPerHour);

/**
 * A Team Table quote split the way customers read it: the first hour, then
 * any time after it, or one line for a booking shorter than an hour. The line
 * amounts always sum to the quoted base plus usage.
 */
export type TableHourlyBreakdown =
  | {
      readonly kind: "under-hour";
      readonly minutes: number;
      readonly amount: Money;
    }
  | {
      readonly kind: "hourly";
      readonly firstHour: Money;
      readonly additional?: {
        readonly minutes: number;
        readonly amount: Money;
      };
    };

export const getTableHourlyBreakdown = ({
  baseAmount,
  usageAmount,
  durationMinutes,
}: {
  readonly baseAmount: Money;
  readonly usageAmount: Money;
  readonly durationMinutes: number;
}): TableHourlyBreakdown => {
  const total = baseAmount.value + usageAmount.value;
  if (durationMinutes < minutesPerHour) {
    return {
      kind: "under-hour",
      minutes: durationMinutes,
      amount: moneyWithValue(total, baseAmount),
    };
  }
  const additionalMinutes = durationMinutes - minutesPerHour;
  const additionalValue = Math.round(
    (usageAmount.value * additionalMinutes) / durationMinutes
  );
  return {
    kind: "hourly",
    firstHour: moneyWithValue(total - additionalValue, baseAmount),
    ...(additionalMinutes > 0 && {
      additional: {
        minutes: additionalMinutes,
        amount: moneyWithValue(additionalValue, baseAmount),
      },
    }),
  };
};
