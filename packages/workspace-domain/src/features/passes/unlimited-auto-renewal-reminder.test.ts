import { describe, expect, test } from "bun:test";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import { unlimitedPassDays } from "./pass-offer";
import { getUnlimitedAutoRenewalReminderPeriod } from "./unlimited-auto-renewal-reminder";

const plainDate = (date: string) => plainDateStringSchema.make(date);

describe("Unlimited automatic renewal reminders", () => {
  test("describes the inclusive next Unlimited period", () => {
    const period = getUnlimitedAutoRenewalReminderPeriod(
      plainDate("2027-03-31")
    );
    expect(period.startsOn.toString()).toBe("2027-03-31");
    expect(period.endsOn.toString()).toBe("2027-04-29");
    expect(
      period.endsOn.since(period.startsOn, { largestUnit: "day" }).days + 1
    ).toBe(unlimitedPassDays);
  });
});
