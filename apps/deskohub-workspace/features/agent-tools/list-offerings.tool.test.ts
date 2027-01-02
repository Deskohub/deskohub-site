import "@/shared/testing/workspace-test-env";
import { describe, expect, test } from "bun:test";
import { entryPackTerms } from "@deskohub/workspace-domain/features/passes/entry-pack-terms";
import { Effect, type Schema } from "effect";
import { m } from "@/features/i18n";
import { getTeamTablePeopleRange } from "./booking-widget/booking-draft";
import { listOfferingsResultSchema } from "./list-offerings.schema";

const {
  agentToolResultOf,
  agentToolTestOfficeSeats,
  makeAgentToolTestServices,
  workspaceDateFromToday,
} = await import("./agent-tools.test-utils");
const { listOfferingsTool } = await import(
  "@deskohub/workspace-backend/features/agent-tools/list-offerings.tool"
);

const listOfferings = (
  args: Schema.Json,
  services = makeAgentToolTestServices()
) =>
  listOfferingsTool
    .call(args)
    .pipe(Effect.provide(services.layer), Effect.runPromise)
    .then(agentToolResultOf(listOfferingsResultSchema));

const czk = (amount: number) => ({ amount, currency: "CZK" });

describe("list_offerings", () => {
  test("tells what an Entry pack buyer must know only while packs are on sale", async () => {
    const terms = async (passesOpen: boolean) =>
      (await listOfferings({}, makeAgentToolTestServices({ passesOpen })))
        .entry_pack_terms;

    expect(await terms(true)).toBe(entryPackTerms);
    expect(await terms(false)).toBeUndefined();
  });

  test("lists one one-hour Team Table price per offered size only while enabled", async () => {
    const tableOfferings = (teamTableEnabled: boolean) =>
      listOfferings(
        {},
        makeAgentToolTestServices({
          teamTableEnabled,
          teamTableSizes: [8, 4, 4],
        })
      );

    expect((await tableOfferings(false)).offerings).not.toContainEqual(
      expect.objectContaining({ family: "table" })
    );
    const { offerings } = await tableOfferings(true);
    expect(offerings.filter(({ family }) => family === "table")).toEqual([
      expect.objectContaining({
        seats: 4,
        duration_minutes: 60,
        price: czk(400),
        seat_price: czk(100),
        advertised_price: czk(400),
        following_hour_price: czk(0),
      }),
      expect.objectContaining({
        seats: 8,
        duration_minutes: 60,
        price: czk(800),
        seat_price: czk(100),
        advertised_price: czk(800),
        following_hour_price: czk(0),
      }),
    ]);
  });

  test.each([
    { unchecked: "every size", seats: [4, 6] },
    { unchecked: "the largest size", seats: [6] },
    { unchecked: "a smaller size", seats: [4] },
  ])(
    "keeps every Team Table size when the sale on $unchecked can't be checked",
    async ({ seats: uncheckedSeats }) => {
      const { offerings } = await listOfferings(
        {},
        makeAgentToolTestServices({
          teamTableEnabled: true,
          teamTableSizes: [4, 6],
          saleBasisPoints: 2500,
          isUnchecked: (product) =>
            product.kind === "table" && uncheckedSeats.includes(product.seats),
        })
      );

      expect(offerings.filter(({ family }) => family === "table")).toEqual(
        [4, 6].map((seats) => {
          const discount = uncheckedSeats.includes(seats) ? 0 : seats * 25;
          return expect.objectContaining({
            seats,
            price: czk(seats * 100),
            advertised_price: czk(seats * 100 - discount),
            discount: czk(discount),
          });
        })
      );
      expect(getTeamTablePeopleRange(offerings)).toEqual({ min: 2, max: 6 });
    }
  );

  test("lists every product at its catalog and advertised price with its reservation page", async () => {
    const services = makeAgentToolTestServices();
    const result = await listOfferings({}, services);

    expect(result.offerings).toEqual([
      expect.objectContaining({
        family: "cowork",
        tier: "open-space",
        name: "Open Space",
        price: czk(290),
        price_unit: "day",
        advertised_price: czk(290),
        discount: czk(0),
        usage: m.publicOfferingOpenSpaceUsage({}, { locale: "en-US" }),
        add_ons: [
          {
            id: "coffee",
            name: "Coffee",
            price: czk(50),
            price_unit: "day",
            included: false,
          },
        ],
        reservation_url:
          "http://deskohub.test/reservation/cowork?entryTier=open-space",
      }),
      expect.objectContaining({
        family: "cowork",
        tier: "reserved-desk",
        price: czk(410),
        advertised_price: czk(410),
        add_ons: [
          expect.objectContaining({
            id: "coffee",
            price: czk(0),
            included: true,
          }),
          expect.objectContaining({
            id: "workstation",
            price: czk(120),
            included: false,
            options: expect.arrayContaining([
              expect.objectContaining({ id: "2x27-qhd" }),
            ]),
          }),
        ],
      }),
      expect.objectContaining({
        family: "meeting-room",
        duration: "hour:1",
        duration_label: "1 hour",
        price: czk(350),
        price_unit: "booking",
        advertised_price: czk(350),
        discount: czk(0),
        reservation_url:
          "http://deskohub.test/reservation/meeting-room?duration=hour%3A1",
      }),
      expect.objectContaining({ duration: "hour:4", price: czk(980) }),
      expect.objectContaining({ duration: "day:1", price: czk(1820) }),
      expect.objectContaining({
        family: "office",
        price: czk(530),
        seat_price: czk(315),
        advertised_price: czk(845),
        discount: czk(0),
        max_seats: agentToolTestOfficeSeats,
        max_duration_hours: 672,
        reservation_url: "http://deskohub.test/reservation/office",
      }),
    ]);
    expect(result.advertised_on).toBe(workspaceDateFromToday(0));
    expect(result.business).toEqual({
      name: "Deskohub Workspace",
      address: "Turnovská 430/10, 180 00 Praha 8",
      opening_hours: m.publicOfferingAlwaysOpen({}, { locale: "en-US" }),
      booking: m.agentToolBookingHandoff({}, { locale: "en-US" }),
    });
    expect(services.snapshotReads).toEqual(["tables"]);
    expect(services.dotyposRequests).toEqual([]);
  });

  test("advertises today's public sale beside the regular price", async () => {
    const services = makeAgentToolTestServices({ saleBasisPoints: 5000 });
    const result = await listOfferings({}, services);
    const byName = (family: string, key?: string) =>
      result.offerings.find(
        (offering) =>
          offering.family === family &&
          (key === undefined ||
            offering.tier === key ||
            offering.duration === key)
      );

    expect(byName("cowork", "open-space")).toMatchObject({
      price: czk(290),
      advertised_price: czk(145),
      discount: czk(145),
      add_ons: [expect.objectContaining({ id: "coffee", price: czk(50) })],
    });
    expect(byName("cowork", "reserved-desk")).toMatchObject({
      price: czk(410),
      advertised_price: czk(205),
    });
    expect(byName("meeting-room", "day:1")).toMatchObject({
      price: czk(1820),
      advertised_price: czk(910),
    });
    expect(byName("office")).toMatchObject({
      price: czk(530),
      seat_price: czk(315),
      starting_price: czk(845),
      advertised_price: czk(422.5),
      discount: czk(422.5),
    });
    expect(services.snapshotReads).toEqual(["tables"]);
    expect(services.dotyposRequests).toEqual([]);
  });

  test("names products and hours in Czech", async () => {
    const result = await listOfferings({ locale: "cs-CZ" });

    expect(result.business.opening_hours).toBe(
      m.publicOfferingAlwaysOpen({}, { locale: "cs-CZ" })
    );
    expect(result.offerings[0]).toMatchObject({
      usage: m.publicOfferingOpenSpaceUsage({}, { locale: "cs-CZ" }),
      add_ons: [{ name: m.reservationCoffeeLabel({}, { locale: "cs-CZ" }) }],
    });
    expect(result.offerings[2]).toMatchObject({
      name: m.reservationTierMeetingRoomTitle({}, { locale: "cs-CZ" }),
      duration_label: m.reservationMeetingRoomDurationHours(
        { count: 1 },
        { locale: "cs-CZ" }
      ),
    });
  });

  test("leaves the office out while office reservations are closed", async () => {
    const result = await listOfferings(
      {},
      makeAgentToolTestServices({ officeEnabled: false })
    );

    expect(result.offerings.map(({ family }) => family)).not.toContain(
      "office"
    );
  });

  test("keeps the office without a seat maximum when its capacity is unreadable", async () => {
    const result = await listOfferings(
      {},
      makeAgentToolTestServices({ tables: [] })
    );
    const office = result.offerings.find(({ family }) => family === "office");

    expect(office).toMatchObject({ price: czk(530) });
    expect(office).not.toHaveProperty("max_seats");
  });
});
