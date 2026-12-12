import type { PlainDate } from "../../shared/utils/temporal";
import { unlimitedPassDays } from "./pass-offer";

export const unlimitedAutoRenewalReminderLeadDays = 7;

/** The inclusive dates covered by the next Unlimited period. */
export const getUnlimitedAutoRenewalReminderPeriod = (
  nextRenewalOn: PlainDate
) => {
  const startsOn = Temporal.PlainDate.from(nextRenewalOn);
  return {
    startsOn,
    endsOn: startsOn.add({ days: unlimitedPassDays - 1 }),
  };
};
