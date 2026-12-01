import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Result, Schema } from "effect";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "../../shared/utils/temporal";
import {
  getWorkspaceOfficeProductKey,
  workspaceOfficeProductKeySchema,
} from "./office-reservation";
import {
  getOfficeReservationDayCount,
  getOfficeReservationDefaultValues,
  getOfficeReservationEndsOn,
  getOfficeReservationIntervalInput,
  getOfficeReservationMaximumDayCount,
  getOfficeReservationMaximumEndsOn,
  getOfficeReservationOrder,
  getOfficeReservationSelection,
  getStoredOfficeReservationDetails,
  isOfficeReservationWithinMaximumDuration,
  normalizedOfficeReservationOrderSchema,
  officeReservationDetailsSchema,
  officeReservationOrderSchema,
  officeReservationSchema,
  storedOfficeReservationDetailsSchema,
  workspaceOfficeProductIdentitySchema,
} from "./office-reservation.i18n";
import { getCurrentWorkspaceDate } from "./reservation-date";

const testEmailAddressForAda = testEmailAddress("ada");

const safeParseForm = Schema.decodeUnknownResult(officeReservationSchema("CZ"));
const safeParseOrder = Schema.decodeUnknownResult(
  officeReservationOrderSchema("CZ")
);
const safeParseDetails = Schema.decodeUnknownResult(
  officeReservationDetailsSchema
);
const safeParseStoredDetails = Schema.decodeUnknownResult(
  storedOfficeReservationDetailsSchema,
  { onExcessProperty: "error" }
);
const validCustomer = {
  name: "Ada Lovelace",
  email: testEmailAddressForAda,
  phone: "+420777777777",
  marketingConsent: false,
};

describe("office reservation", () => {
  test("owns the complete office product identity and key", () => {
    const product = { kind: "office", seats: 3, dayCount: 2 } as const;

    expect(getWorkspaceOfficeProductKey(product)).toBe("office:3:2");
    expect(
      Schema.decodeUnknownSync(workspaceOfficeProductIdentitySchema)(product)
    ).toEqual(product);
    expect(
      Schema.decodeUnknownSync(workspaceOfficeProductKeySchema)("office:3:2")
    ).toBe("office:3:2");
    expect(() =>
      Schema.decodeUnknownSync(workspaceOfficeProductKeySchema)("office")
    ).toThrow();
  });

  test("accepts an inclusive multi-day range and total seats", () => {
    const startsOn = Temporal.Now.plainDateISO().add({ days: 1 }).toString();
    const result = safeParseForm({
      ...validCustomer,
      startsOn,
      dayCount: 3,
      seats: 3,
    });

    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.dayCount).toBe(3);
      const reservation = getOfficeReservationOrder(result.success);
      expect(getOfficeReservationDayCount(reservation)).toBe(3);
      expect(reservation.endsOn).toBe(
        plainDateStringSchema.make(
          Temporal.PlainDate.from(startsOn).add({ days: 2 }).toString()
        )
      );
      expect(result.success.seats).toBe(3);
    }
  });

  test("caps a stay before the first unavailable date and the one-month horizon", () => {
    const today = Temporal.PlainDate.from("2026-08-10");
    const maximumEndsOn = getOfficeReservationMaximumEndsOn(today);

    expect(maximumEndsOn.toString()).toBe("2026-09-10");
    expect(
      getOfficeReservationMaximumDayCount({
        startsOn: "2026-08-20",
        maximumEndsOn,
        unavailableDates: ["2026-08-23", "2026-09-01"],
      })
    ).toBe(3);
    expect(
      getOfficeReservationMaximumDayCount({
        startsOn: "2026-09-09",
        maximumEndsOn,
        unavailableDates: [],
      })
    ).toBe(2);
    expect(
      getOfficeReservationEndsOn({ startsOn: "2026-08-20", dayCount: 3 })
    ).toBe("2026-08-22");
  });

  test("caps office stays by exact elapsed hours across Prague DST", () => {
    const maximumEndsOn = Temporal.PlainDate.from("2026-11-01");

    for (const [startsOn, expectedMaximumDayCount] of [
      ["2026-08-10", 28],
      ["2026-03-10", 28],
      ["2026-10-01", 27],
    ] as const) {
      expect(
        getOfficeReservationMaximumDayCount({
          startsOn,
          maximumEndsOn,
          unavailableDates: [],
        })
      ).toBe(expectedMaximumDayCount);
    }

    expect(
      isOfficeReservationWithinMaximumDuration({
        startsOn: "2026-08-10",
        endsOn: "2026-09-06",
      })
    ).toBe(true);
    expect(
      isOfficeReservationWithinMaximumDuration({
        startsOn: "2026-10-01",
        endsOn: "2026-10-28",
      })
    ).toBe(false);
  });

  test("keeps marketing consent in form state and resets it on restoration", () => {
    const startsOn = Temporal.Now.plainDateISO().add({ days: 1 }).toString();
    const result = safeParseForm({
      ...validCustomer,
      marketingConsent: true,
      startsOn,
      dayCount: 3,
      seats: 3,
    });

    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.marketingConsent).toBe(true);
      const reservation = getOfficeReservationOrder(result.success);
      expect(reservation).not.toHaveProperty("marketingConsent");
      expect(
        getOfficeReservationDefaultValues(reservation).marketingConsent
      ).toBe(false);
      expect(getOfficeReservationDefaultValues(reservation)).toMatchObject({
        startsOn,
        dayCount: 3,
      });
      expect(getOfficeReservationDefaultValues(reservation)).not.toHaveProperty(
        "endsOn"
      );
    }

    expect(
      Result.isFailure(
        safeParseForm({
          ...validCustomer,
          marketingConsent: undefined,
          startsOn,
          dayCount: 3,
          seats: 3,
        })
      )
    ).toBe(true);
  });

  test("rejects invalid day and seat counts", () => {
    const startsOn = Temporal.Now.plainDateISO().add({ days: 1 }).toString();
    for (const input of [
      { startsOn, dayCount: 0, seats: 1 },
      { startsOn, dayCount: 1.5, seats: 1 },
      { startsOn, dayCount: 3, seats: 1.5 },
      { startsOn, dayCount: 3, seats: 0 },
    ]) {
      expect(
        Result.isFailure(safeParseForm({ ...validCustomer, ...input }))
      ).toBe(true);
    }
  });

  test("rejects a reservation whose last day is beyond one month", () => {
    const today = Temporal.Now.plainDateISO();
    const dayCount =
      today.until(today.add({ months: 1 }), {
        largestUnit: "day",
      }).days + 2;

    expect(
      Result.isFailure(
        safeParseForm({
          ...validCustomer,
          startsOn: today.toString(),
          dayCount,
          seats: 1,
        })
      )
    ).toBe(true);
  });

  test("rejects form and order ranges longer than 672 elapsed hours", () => {
    const today = getCurrentWorkspaceDate();
    const startsOn = today.toString();
    const endsOn = today.add({ days: 28 }).toString();

    expect(
      Result.isFailure(
        safeParseForm({
          ...validCustomer,
          startsOn,
          dayCount: 29,
          seats: 1,
        })
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        safeParseOrder({
          kind: "office",
          name: validCustomer.name,
          email: validCustomer.email,
          phone: validCustomer.phone,
          startsOn,
          endsOn,
          seats: 1,
        })
      )
    ).toBe(true);
  });

  test("rejects an order that starts before the current Prague date", () => {
    const today = getCurrentWorkspaceDate();

    expect(
      Result.isFailure(
        safeParseOrder({
          kind: "office",
          name: validCustomer.name,
          email: validCustomer.email,
          phone: validCustomer.phone,
          startsOn: today.subtract({ days: 1 }).toString(),
          endsOn: today.toString(),
          seats: 1,
        })
      )
    ).toBe(true);
  });

  test("keeps historical persisted details decodable while validating order", () => {
    const result = safeParseDetails({
      kind: "office",
      startsOn: "2020-06-10",
      endsOn: "2020-06-12",
      seats: 3,
    });

    expect(Result.isSuccess(result)).toBe(true);
    expect(
      Result.isSuccess(
        safeParseDetails({
          kind: "office",
          startsOn: "2020-06-01",
          endsOn: "2020-07-01",
          seats: 3,
        })
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        safeParseDetails({
          kind: "office",
          startsOn: "2020-06-12",
          endsOn: "2020-06-10",
          seats: 3,
        })
      )
    ).toBe(true);
  });

  test("projects a whole Prague calendar day across DST", () => {
    expect(
      getOfficeReservationIntervalInput({
        startsOn: "2026-03-29",
        endsOn: "2026-03-29",
      })
    ).toEqual({
      startsAt: instantStringSchema.make("2026-03-28T23:00:00Z"),
      endsAt: instantStringSchema.make("2026-03-29T22:00:00Z"),
    });
  });

  test("persists office seats and days without Dotypos-owned dates", () => {
    expect(
      getStoredOfficeReservationDetails({
        kind: "office",
        startsOn: "2099-06-10",
        endsOn: "2099-06-11",
        seats: 3,
      })
    ).toEqual({ kind: "office", seats: 3, dayCount: 2 });

    for (const details of [
      { kind: "office", seats: 3, dayCount: 2 },
      // Written before snapshots recorded the product.
      { kind: "office" },
    ]) {
      expect(Result.isSuccess(safeParseStoredDetails(details))).toBe(true);
    }
    expect(
      Result.isFailure(
        safeParseStoredDetails({
          kind: "office",
          startsOn: "2099-06-10",
          seats: 3,
        })
      )
    ).toBe(true);
  });
});

describe("retired reservation customer message", () => {
  test("drops a legacy customer message on strict normalized decode", () => {
    const startsOn = getCurrentWorkspaceDate().add({ days: 1 });
    const reservation = Schema.decodeUnknownSync(
      normalizedOfficeReservationOrderSchema,
      { onExcessProperty: "error" }
    )({
      kind: "office",
      name: "Ada Lovelace",
      email: testEmailAddressForAda,
      phone: "+420777777777",
      message: "Legacy office note.",
      startsOn: startsOn.toString(),
      endsOn: startsOn.add({ days: 1 }).toString(),
      seats: 2,
    });

    expect(reservation).not.toHaveProperty("message");
    expect(reservation.name).toBe("Ada Lovelace");
    expect(getOfficeReservationDefaultValues(reservation)).not.toHaveProperty(
      "message"
    );
  });
});

describe("getOfficeReservationSelection", () => {
  test("repeats whole Prague calendar days across DST", () => {
    expect(
      getOfficeReservationSelection({
        startsAt: Temporal.Instant.from("2026-03-28T23:00:00Z"),
        endsAt: Temporal.Instant.from("2026-03-30T22:00:00Z"),
        seats: 3,
      })
    ).toEqual({ dayCount: 2, seats: 3 });
  });

  test("rejects intervals that are not whole days and invalid seats", () => {
    expect(
      getOfficeReservationSelection({
        startsAt: Temporal.Instant.from("2026-06-10T08:00:00Z"),
        endsAt: Temporal.Instant.from("2026-06-11T22:00:00Z"),
        seats: 2,
      })
    ).toBeNull();
    expect(
      getOfficeReservationSelection({
        startsAt: Temporal.Instant.from("2026-06-09T22:00:00Z"),
        endsAt: Temporal.Instant.from("2026-06-10T22:00:00Z"),
        seats: 0,
      })
    ).toBeNull();
    expect(
      getOfficeReservationSelection({
        startsAt: Temporal.Instant.from("2026-06-10T22:00:00Z"),
        endsAt: Temporal.Instant.from("2026-06-10T22:00:00Z"),
        seats: 1,
      })
    ).toBeNull();
  });
});

describe("office reservation selection", () => {
  test("rejects an interval a millisecond past Workspace midnight", () => {
    expect(
      getOfficeReservationSelection({
        startsAt: Temporal.Instant.from("2026-06-11T22:00:00.001Z"),
        endsAt: Temporal.Instant.from("2026-06-14T22:00:00.001Z"),
        seats: 3,
      })
    ).toBeNull();
  });
});

describe("office product key", () => {
  test.each(["office:3", "office:0:2", "office:1.5:2", "office:3:0"])(
    "rejects the non-canonical key %s",
    (key) => {
      expect(() =>
        Schema.decodeUnknownSync(workspaceOfficeProductKeySchema)(key)
      ).toThrow();
    }
  );
});
