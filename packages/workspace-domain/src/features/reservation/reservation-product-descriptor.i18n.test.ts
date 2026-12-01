import { describe, expect, test } from "bun:test";
import { supportedLocales as locales } from "@deskohub/i18n/locale-registry";
import {
  workspaceCoworkHistoricalTiers,
  workspaceCoworkTiers,
  workspaceMeetingRoomCatalog,
  workspaceProductMonitorOptions,
} from "../checkout/product-catalog";
import { getMeetingRoomReservationDurationKey } from "./meeting-room-reservation-duration";
import { workspaceReservationKindSchema } from "./reservation-kind";
import {
  type ReservationProductProperty,
  reservationProductFamilies,
} from "./reservation-product-descriptor.i18n";

const enumProperty = (
  family: keyof typeof reservationProductFamilies,
  id: string
) => {
  const property: ReservationProductProperty | undefined =
    reservationProductFamilies[family].properties.find(
      (candidate) => candidate.id === id
    );
  if (property?.kind !== "enum") throw new Error(`${family}.${id} not enum`);
  return property;
};

describe("reservation product descriptor", () => {
  test("describes every reservation family under its own ID", () => {
    expect(Object.keys(reservationProductFamilies).sort()).toEqual(
      [...workspaceReservationKindSchema.literals].sort()
    );
    for (const [id, family] of Object.entries(reservationProductFamilies)) {
      expect<string>(family.id).toBe(id);
    }
  });

  test("gives each property of a family a unique ID", () => {
    for (const family of Object.values(reservationProductFamilies)) {
      const ids = family.properties.map(({ id }) => id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  test("lists every cowork tier and marks only the historical ones retired", () => {
    const tier = enumProperty("cowork", "tier");

    expect(tier.values.map(({ id }) => id)).toEqual([...workspaceCoworkTiers]);
    expect(
      tier.values.filter(({ retired }) => retired).map(({ id }) => id)
    ).toEqual([...workspaceCoworkHistoricalTiers]);
  });

  test("lists every monitor option and meeting-room offer from the catalog", () => {
    expect(
      enumProperty("cowork", "monitor").values.map(({ id }) => id)
    ).toEqual([...workspaceProductMonitorOptions]);
    expect(
      enumProperty("meeting-room", "offer").values.map(({ id }) => id)
    ).toEqual(
      workspaceMeetingRoomCatalog.map(({ duration }) =>
        getMeetingRoomReservationDurationKey(duration)
      )
    );
  });

  test("names every enum value in every locale", () => {
    for (const family of Object.values(reservationProductFamilies)) {
      for (const property of family.properties) {
        if (property.kind !== "enum") continue;
        for (const value of property.values) {
          for (const locale of locales) {
            expect(value.name(locale).trim()).not.toBe("");
          }
        }
      }
    }
  });
});
