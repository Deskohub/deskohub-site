import { expect, test } from "bun:test";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import { getPassStatusOn } from "./pass";
import { getHeldUnlimitedPassStatus } from "./unlimited-pass-period";

const day = (value: string) => plainDateStringSchema.make(value);
const active = {
  status: "active",
  validFrom: day("2027-03-10"),
  validUntil: day("2027-04-09"),
  accessEndsOn: null,
  paymentState: "paid",
} as const;
const granted = { ...active, paymentState: "complimentary" } as const;
const withdrawn = {
  ...active,
  status: "withdrawn",
  accessEndsOn: active.validFrom,
} as const;
const cancelled = {
  ...active,
  status: "cancelled",
  accessEndsOn: day("2027-03-13"),
} as const;

for (const [name, pass, date, held, staff] of [
  [
    "a pass before its first day",
    active,
    "2027-03-09",
    "upcoming",
    "scheduled",
  ],
  ["a pass on its first day", active, "2027-03-10", "active", "active"],
  ["a pass on its last day", active, "2027-04-08", "active", "active"],
  ["a pass after its last day", active, "2027-04-09", "expired", "expired"],
  ["a granted pass", granted, "2027-03-10", "active", "active"],
  [
    "a cancelled pass on its last included day",
    cancelled,
    "2027-03-12",
    "active",
    "cancelled",
  ],
  [
    "a cancelled pass after that day",
    cancelled,
    "2027-03-13",
    "ended",
    "cancelled",
  ],
  [
    "a pass withdrawn before its start",
    withdrawn,
    "2027-03-09",
    "ended",
    "withdrawn",
  ],
] as const) {
  test(`${name} is ${held} for its holder and ${staff} for staff`, () => {
    const plainDate = Temporal.PlainDate.from(date);
    expect(getHeldUnlimitedPassStatus(pass, plainDate).status).toBe(held);
    expect(getPassStatusOn(pass, plainDate)).toBe(staff);
  });
}

test("counts the days of a cancelled pass through its last included day", () => {
  expect(
    getHeldUnlimitedPassStatus(cancelled, Temporal.PlainDate.from("2027-03-11"))
  ).toEqual({ status: "active", day: 2, totalDays: 3 });
});
