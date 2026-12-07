import type {
  CustomerCheckoutSummary,
  CustomerCheckoutSummaryDiscount,
  CustomerCheckoutSummaryItem,
  CustomerDiscountAdjustment,
  CustomerMonitorOption,
  CustomerVatStatus,
  Money,
} from "@deskohub/workspace-customer-api";

/** What a price line charges for. */
export type PriceLineSubject =
  /** The booked product, `product:<product key>`. */
  | { readonly _tag: "Product"; readonly product: string }
  /** An office product line's access part. */
  | {
      readonly _tag: "OfficeAccess";
      readonly dayCount: number;
      /** The access price of one day, where the quote gives it. */
      readonly dailyRate?: Money;
    }
  /** An office product line's seats part. */
  | {
      readonly _tag: "OfficeSeats";
      readonly seats: number;
      readonly dayCount: number;
      /** The price of one seat for one day, where the quote gives it. */
      readonly dailySeatRate?: Money;
    }
  | { readonly _tag: "Coffee" }
  /** A Team Table booking of at least an hour: its first hour. */
  | { readonly _tag: "TeamTableFirstHour" }
  /** A Team Table booking's time after its first hour. */
  | { readonly _tag: "TeamTableAdditionalTime"; readonly minutes: number }
  /** A Team Table booking shorter than an hour, whole. */
  | { readonly _tag: "TeamTableShortBooking"; readonly minutes: number }
  /** The monitor workstation, with the monitor setup it is configured with. */
  | {
      readonly _tag: "Workstation";
      readonly monitorOption?: CustomerMonitorOption;
    }
  /** A meeting room's early setup: the customer may come in at `startsAt`. */
  | { readonly _tag: "EarlySetup"; readonly startsAt: string }
  | { readonly _tag: "Other"; readonly key: string };

/** The subjects a summary item names on its own. */
export type SummaryItemSubject = Extract<
  PriceLineSubject,
  { readonly _tag: "Product" | "Coffee" | "Workstation" | "Other" }
>;

/** One line of an itemized price. */
export type PriceLine =
  | {
      readonly _tag: "Charge";
      readonly key: string;
      readonly subject: PriceLineSubject;
      readonly amount: Money;
    }
  | {
      readonly _tag: "Reduction";
      readonly key: string;
      readonly discountId: string;
      /** The discount's name as the pricing response gives it. */
      readonly label: string;
      /** How the discount is worked out, such as 20% off. */
      readonly adjustment: CustomerDiscountAdjustment;
      /** What the discount takes off, positive. */
      readonly amount: Money;
    };

/** The itemized price: its lines and the total they add up to. */
export interface PriceBreakdown {
  readonly lines: ReadonlyArray<PriceLine>;
  /** The response's total, never summed by the app. */
  readonly total: Money;
  /** The seller's VAT status: only a VAT payer's total has a tax note. */
  readonly vatStatus: CustomerVatStatus;
}

/**
 * What a summary item names: `product:<product key>`, `addon:coffee`,
 * `addon:workstation` with its monitor setup, anything else as itself.
 */
const summaryItemSubject = ({
  key,
  monitorOption,
}: Pick<
  CustomerCheckoutSummaryItem,
  "key" | "monitorOption"
>): SummaryItemSubject => {
  const [prefix, ...rest] = key.split(":");
  if (prefix === "product") return { _tag: "Product", product: rest.join(":") };
  if (key === "addon:coffee") return { _tag: "Coffee" };
  if (key === "addon:workstation") {
    return monitorOption === undefined
      ? { _tag: "Workstation" }
      : { _tag: "Workstation", monitorOption };
  }
  return { _tag: "Other", key };
};

const totalKey = "total:final";

/**
 * An office product line's two parts, both before discounts: access, and
 * `seatsAmount` (every seat for the days booked), as the answer totals them.
 */
const officeCharges = (
  item: CustomerCheckoutSummaryItem
): ReadonlyArray<PriceLine> | undefined => {
  const {
    key,
    dayCount,
    seats,
    accessAmount,
    seatsAmount,
    dailyAccessRate,
    dailySeatRate,
  } = item;
  if (
    dayCount === undefined ||
    seats === undefined ||
    accessAmount === undefined ||
    seatsAmount === undefined
  ) {
    return undefined;
  }
  return [
    {
      _tag: "Charge",
      key: `${key}:access`,
      subject: {
        _tag: "OfficeAccess",
        dayCount,
        ...(dailyAccessRate === undefined
          ? {}
          : { dailyRate: dailyAccessRate }),
      },
      amount: accessAmount,
    },
    {
      _tag: "Charge",
      key: `${key}:seats`,
      subject: {
        _tag: "OfficeSeats",
        seats,
        dayCount,
        ...(dailySeatRate === undefined ? {} : { dailySeatRate }),
      },
      amount: seatsAmount,
    },
  ];
};

/** A summary discount as the reduction line it reads as. */
export const discountLine = (
  itemKey: string,
  { discount, amount }: CustomerCheckoutSummaryDiscount
): PriceLine => ({
  _tag: "Reduction",
  key: `${itemKey}:discount:${discount.id}`,
  discountId: discount.id,
  label: discount.label,
  adjustment: discount.adjustment,
  amount,
});

/** A meeting room's early setup, after the room's discounts: free, as priced. */
const earlySetupLines = ({
  key,
  earlySetup,
}: CustomerCheckoutSummaryItem): PriceLine[] =>
  earlySetup === undefined
    ? []
    : [
        {
          _tag: "Charge",
          key: `${key}:early-setup`,
          subject: { _tag: "EarlySetup", startsAt: earlySetup.startsAt },
          amount: earlySetup.amount,
        },
      ];

const teamTableFirstHourMinutes = 60;

/** The booked minutes in a Team Table product key, `product:table:<seats>:<minutes>`. */
const teamTableMinutes = (key: string) => {
  const [prefix, kind, , minutes] = key.split(":");
  if (prefix !== "product" || kind !== "table") return undefined;
  const value = Number(minutes);
  return Number.isInteger(value) && value > 0 ? value : undefined;
};

/**
 * A Team Table product line before discounts, priced as its first hour and
 * the time after it, or as one line when shorter than an hour. The base fee
 * belongs to the first hour; the usage fee is split by minutes, the
 * remainder going to the additional time, so the lines keep the exact sum.
 */
const teamTableCharges = ({
  key,
  baseAmount,
  usageAmount,
}: CustomerCheckoutSummaryItem): ReadonlyArray<PriceLine> | undefined => {
  const minutes = teamTableMinutes(key);
  if (
    baseAmount === undefined ||
    usageAmount === undefined ||
    usageAmount.value === 0 ||
    minutes === undefined
  ) {
    return undefined;
  }
  if (minutes < teamTableFirstHourMinutes) {
    return [
      {
        _tag: "Charge",
        key: `${key}:short`,
        subject: { _tag: "TeamTableShortBooking", minutes },
        amount: { ...usageAmount, value: baseAmount.value + usageAmount.value },
      },
    ];
  }
  const firstHourUsage = Math.round(
    (usageAmount.value * teamTableFirstHourMinutes) / minutes
  );
  const firstHour: PriceLine = {
    _tag: "Charge",
    key: `${key}:first-hour`,
    subject: { _tag: "TeamTableFirstHour" },
    amount: { ...usageAmount, value: baseAmount.value + firstHourUsage },
  };
  if (minutes === teamTableFirstHourMinutes) return [firstHour];
  return [
    firstHour,
    {
      _tag: "Charge",
      key: `${key}:additional-time`,
      subject: {
        _tag: "TeamTableAdditionalTime",
        minutes: minutes - teamTableFirstHourMinutes,
      },
      amount: { ...usageAmount, value: usageAmount.value - firstHourUsage },
    },
  ];
};

const itemLines = (item: CustomerCheckoutSummaryItem): PriceLine[] => [
  ...(officeCharges(item) ??
    teamTableCharges(item) ?? [
      {
        _tag: "Charge",
        key: item.key,
        subject: summaryItemSubject(item),
        amount: item.originalAmount ?? item.amount,
      },
    ]),
  ...(item.discounts ?? []).map((discount) => discountLine(item.key, discount)),
  ...earlySetupLines(item),
];

/**
 * The pricing response's itemized price, in its order: each line at its
 * price before discounts, followed by one reduction per discount on it, and
 * a meeting room's free early setup last, so the lines add up to the
 * response's total. The final total line is the
 * breakdown's `total`, not a line.
 */
export const priceBreakdown = (
  summary: CustomerCheckoutSummary
): PriceBreakdown => ({
  lines: summary.sections.flatMap((section) =>
    section.items.filter((item) => item.key !== totalKey).flatMap(itemLines)
  ),
  total: summary.total,
  vatStatus: summary.vatStatus,
});

/** A line's amount with its sign: a reduction is negative. */
export const priceLineAmount = (line: PriceLine): Money =>
  line._tag === "Reduction"
    ? { ...line.amount, value: -Math.abs(line.amount.value) }
    : line.amount;
