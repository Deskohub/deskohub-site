import type { PlainDate } from "../../shared/utils/temporal";
import type { OrderPaymentState } from "../order/order";
import { getPassStatusOn, isPassPaidOrGranted, type PassStatus } from "./pass";

type UnlimitedPassPeriod = {
  readonly validFrom: PlainDate;
  readonly validUntil: PlainDate;
};

type UnlimitedPassAccess = UnlimitedPassPeriod & {
  readonly status: PassStatus;
  readonly accessEndsOn: PlainDate | null;
};

const getUnlimitedPassDay = ({
  validFrom,
  validUntil,
  date,
}: UnlimitedPassPeriod & { readonly date: Temporal.PlainDate }) => {
  if (
    Temporal.PlainDate.compare(date, validFrom) < 0 ||
    Temporal.PlainDate.compare(date, validUntil) >= 0
  ) {
    return undefined;
  }

  const start = Temporal.PlainDate.from(validFrom);
  return {
    day: date.since(start, { largestUnit: "day" }).days + 1,
    totalDays: start.until(validUntil, { largestUnit: "day" }).days,
  };
};

/** A pass keeps access through the last included day of a cancellation. */
export const getUnlimitedPassAccessDay = ({
  status,
  accessEndsOn,
  validUntil,
  ...period
}: UnlimitedPassAccess & { readonly date: Temporal.PlainDate }) => {
  const retainsAccess =
    status === "active" ||
    (accessEndsOn !== null &&
      (status === "cancelled" || status === "withdrawn"));
  return retainsAccess
    ? getUnlimitedPassDay({ ...period, validUntil: accessEndsOn ?? validUntil })
    : undefined;
};

/**
 * An Unlimited pass's status on `date` as its holder sees it on every surface.
 * A cancelled or withdrawn pass stays active through its last included day.
 */
export const getHeldUnlimitedPassStatus = (
  pass: UnlimitedPassAccess & { readonly paymentState: OrderPaymentState },
  date: Temporal.PlainDate
) => {
  const paidOrGranted = isPassPaidOrGranted(pass.paymentState);
  const accessDay = getUnlimitedPassAccessDay({ ...pass, date });
  if (accessDay && (pass.status !== "active" || paidOrGranted)) {
    return { status: "active", ...accessDay } as const;
  }
  const status = getPassStatusOn(
    { ...pass, validUntil: pass.accessEndsOn ?? pass.validUntil },
    date
  );
  if (status === "expired") return { status } as const;
  return {
    status: status === "scheduled" && paidOrGranted ? "upcoming" : "ended",
  } as const;
};
