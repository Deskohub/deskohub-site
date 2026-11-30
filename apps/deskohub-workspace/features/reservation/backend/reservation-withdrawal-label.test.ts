import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { getReservationContractLabel } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { Match, Schema } from "effect";
import { getReservationProductTitle } from "@/features/checkout/product-catalog.i18n";
import { type Locale, locales } from "@/features/i18n";
import {
  type StoredWorkspaceReservationDetails,
  storedWorkspaceReservationDetailsSchema,
} from "@/features/reservation/persistence-contracts";
import {
  formatReservationDisplayDate,
  formatReservationDisplayDateRange,
  formatReservationDisplayDateTimeRange,
} from "@/features/reservation/reservation-date";

const decodeDetails = Schema.decodeUnknownSync(
  storedWorkspaceReservationDetailsSchema
);

const reservedFrom = Temporal.Instant.from("2099-06-01T07:00:00Z");
const reservedUntil = Temporal.Instant.from("2099-06-03T15:00:00Z");

/** The label the website composed from its Paraglide messages before the move. */
const paraglideLabel = (
  reservationDetails: StoredWorkspaceReservationDetails,
  locale: Locale
) => {
  const when = Match.value(reservationDetails).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () => formatReservationDisplayDate(reservedFrom, locale),
      "meeting-room": () =>
        formatReservationDisplayDateTimeRange(
          reservedFrom,
          reservedUntil,
          locale
        ),
      table: () =>
        formatReservationDisplayDateTimeRange(
          reservedFrom,
          reservedUntil,
          locale
        ),
      office: () =>
        formatReservationDisplayDateRange(reservedFrom, reservedUntil, locale),
    })
  );
  return `${getReservationProductTitle(reservationDetails, locale)} · ${when}`;
};

const families = [
  decodeDetails({ kind: "cowork", entryTier: "open-space", coffee: false }),
  decodeDetails({
    kind: "cowork",
    entryTier: "reserved-desk",
    coffee: true,
    monitorOption: "2x27-qhd",
  }),
  decodeDetails({ kind: "cowork", entryTier: "basic", coffee: false }),
  decodeDetails({ kind: "cowork", entryTier: "plus", coffee: true }),
  decodeDetails({
    kind: "cowork",
    entryTier: "profi",
    coffee: true,
    monitorOption: "2x27-qhd",
  }),
  decodeDetails({ kind: "meeting-room" }),
  decodeDetails({ kind: "office" }),
  decodeDetails({ kind: "table" }),
];

describe("getReservationContractLabel", () => {
  test("matches the website's Paraglide label in every locale and family", () => {
    for (const locale of locales) {
      for (const reservationDetails of families) {
        expect(
          getReservationContractLabel(
            { reservationDetails, reservedFrom, reservedUntil },
            locale
          )
        ).toBe(paraglideLabel(reservationDetails, locale));
      }
    }
  });
});
