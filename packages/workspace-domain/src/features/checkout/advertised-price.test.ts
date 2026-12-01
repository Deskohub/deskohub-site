import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  advertisedPriceRequestBatchSize,
  advertisedPriceRequestSchema,
  advertisedPriceRequestsSchema,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { Option, Schema } from "effect";

const decodeRequest = Schema.decodeUnknownOption(advertisedPriceRequestSchema, {
  onExcessProperty: "error",
});
const decodeRequests = Schema.decodeUnknownOption(
  advertisedPriceRequestsSchema,
  { onExcessProperty: "error" }
);

const reservation = {
  kind: "cowork" as const,
  details: {
    kind: "cowork" as const,
    entryTier: "basic" as const,
    coffee: true,
    date: "2026-07-20",
  },
};

describe("advertised price contract", () => {
  test("bounds action batches to a non-empty provider-safe size", () => {
    const request = { locale: "en-US", reservation } as const;

    expect(Option.isNone(decodeRequests([]))).toBe(true);
    expect(
      Option.isSome(
        decodeRequests(
          Array.from({ length: advertisedPriceRequestBatchSize }, () => request)
        )
      )
    ).toBe(true);
    expect(
      Option.isNone(
        decodeRequests(
          Array.from(
            { length: advertisedPriceRequestBatchSize + 1 },
            () => request
          )
        )
      )
    ).toBe(true);
  });

  test.each([
    ["before the reservation date", "2099-06-09"],
    ["more than a day after the reservation date", "2099-06-12"],
  ])(
    "rejects a meeting-room last service date %s",
    (_label, lastServiceDate) => {
      const decoded = decodeRequest({
        locale: "en-US",
        reservation: {
          kind: "meeting-room",
          details: {
            kind: "meeting-room",
            duration: { unit: "hour", amount: 4 },
            reservationDate: "2099-06-10",
            lastServiceDate,
          },
        },
      });

      expect(Option.isNone(decoded)).toBe(true);
    }
  );

  test("rejects office price requests beyond the one-month booking horizon", () => {
    const startsOn = Temporal.Now.plainDateISO();
    const decoded = decodeRequest({
      locale: "en-US",
      reservation: {
        kind: "office",
        details: {
          kind: "office",
          startsOn: startsOn.toString(),
          endsOn: startsOn.add({ months: 1, days: 1 }).toString(),
          seats: 1,
        },
      },
    });

    expect(Option.isNone(decoded)).toBe(true);
  });

  test("rejects office price requests longer than 672 elapsed hours", () => {
    const startsOn = Temporal.Now.plainDateISO();
    const decoded = decodeRequest({
      locale: "en-US",
      reservation: {
        kind: "office",
        details: {
          kind: "office",
          startsOn: startsOn.toString(),
          endsOn: startsOn.add({ days: 28 }).toString(),
          seats: 1,
        },
      },
    });

    expect(Option.isNone(decoded)).toBe(true);
  });

  test("rejects interval data outside meeting-room pricing inputs", () => {
    const decoded = decodeRequest({
      locale: "en-US",
      reservation: {
        kind: "meeting-room",
        details: {
          kind: "meeting-room",
          duration: { unit: "day", amount: 1 },
          reservationDate: "2099-06-10",
          lastServiceDate: "2099-06-10",
          startsAt: "2099-06-10T08:00:00Z",
          endsAt: "2099-06-11T08:00:00Z",
        },
      },
    });

    expect(Option.isNone(decoded)).toBe(true);
  });

  test("strictly rejects contact details at the anonymous request boundary", () => {
    const decoded = decodeRequest({
      locale: "en-US",
      reservation: {
        ...reservation,
        customerEmail: testEmailAddress("ada"),
      },
    });

    expect(Option.isNone(decoded)).toBe(true);
  });

  test("accepts only price-affecting cowork inputs", () => {
    const profiReservation = {
      kind: "cowork" as const,
      details: {
        kind: "cowork" as const,
        entryTier: "profi" as const,
        coffee: true as const,
        date: "2026-07-20",
      },
    };

    expect(
      Option.isSome(
        decodeRequest({
          locale: "en-US",
          reservation: profiReservation,
        })
      )
    ).toBe(true);
    expect(
      Option.isNone(
        decodeRequest({
          locale: "en-US",
          reservation: {
            ...profiReservation,
            details: {
              ...profiReservation.details,
              monitorOption: "2x27-qhd",
            },
          },
        })
      )
    ).toBe(true);
  });
});
