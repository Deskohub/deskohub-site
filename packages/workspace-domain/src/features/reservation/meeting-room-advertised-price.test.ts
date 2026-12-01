import { describe, expect, test } from "bun:test";
import { getMeetingRoomDurationAdvertisedPriceRequests } from "@deskohub/workspace-domain/features/reservation/meeting-room-advertised-price";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";

describe("meeting-room advertised prices", () => {
  test("quotes every product for the selected calendar date", () => {
    const requests = getMeetingRoomDurationAdvertisedPriceRequests({
      locale: "en-US",
      startDateTime: "2099-07-30T10:00",
    });

    expect(requests.every((request) => !("submittedCode" in request))).toBe(
      true
    );
    expect(requests.map(({ reservation }) => reservation.details)).toEqual([
      {
        kind: "meeting-room",
        duration: { unit: "hour", amount: 1 },
        reservationDate: plainDateStringSchema.make("2099-07-30"),
        lastServiceDate: plainDateStringSchema.make("2099-07-30"),
      },
      {
        kind: "meeting-room",
        duration: { unit: "hour", amount: 4 },
        reservationDate: plainDateStringSchema.make("2099-07-30"),
        lastServiceDate: plainDateStringSchema.make("2099-07-30"),
      },
      {
        kind: "meeting-room",
        duration: { unit: "day", amount: 1 },
        reservationDate: plainDateStringSchema.make("2099-07-30"),
        lastServiceDate: plainDateStringSchema.make("2099-07-30"),
      },
    ]);
  });

  test("does not bind advertised price to an hourly clock value", () => {
    const morning = getMeetingRoomDurationAdvertisedPriceRequests({
      locale: "en-US",
      startDateTime: "2099-07-30T10:00",
    });
    const afternoon = getMeetingRoomDurationAdvertisedPriceRequests({
      locale: "en-US",
      startDateTime: "2099-07-30T16:00",
    });

    expect(afternoon).toEqual(morning);
  });

  test("keeps an hourly booking that crosses midnight on its last service date", () => {
    const requests = getMeetingRoomDurationAdvertisedPriceRequests({
      locale: "en-US",
      startDateTime: "2099-07-30T22:00",
    });

    expect(
      requests.map(({ reservation }) => reservation.details.lastServiceDate)
    ).toEqual([
      plainDateStringSchema.make("2099-07-30"),
      plainDateStringSchema.make("2099-07-31"),
      plainDateStringSchema.make("2099-07-30"),
    ]);
  });

  test("keeps an hourly booking ending exactly at midnight on its start date", () => {
    const requests = getMeetingRoomDurationAdvertisedPriceRequests({
      locale: "en-US",
      startDateTime: "2099-07-30T20:00",
    });

    expect(
      requests.map(({ reservation }) => reservation.details.lastServiceDate)
    ).toEqual([
      plainDateStringSchema.make("2099-07-30"),
      plainDateStringSchema.make("2099-07-30"),
      plainDateStringSchema.make("2099-07-30"),
    ]);
  });
});
