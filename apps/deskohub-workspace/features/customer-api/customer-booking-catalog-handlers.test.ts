import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { PostHogFeatureFlagEvaluationError } from "@deskohub/analytics-posthog/feature-flags/node";
import { DotyposTableSchema, DotyposUnavailable } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { listPaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import {
  getPublishedPaymentDocuments,
  publishedPaymentDocuments,
} from "@deskohub/workspace-backend/features/legal/published-payment-documents";
import {
  CustomerAvailability,
  customerAvailabilityReplacementHeader,
} from "@deskohub/workspace-customer-api";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { reservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { Effect, Layer, Schema } from "effect";
import { testCustomerSession } from "@/features/account/backend/account-operations.test-utils";
import { openAdvertisedPriceState } from "@/features/checkout/backend/checkout/advertised-price-state";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { CheckoutUnavailableError } from "@/features/checkout/backend/checkout/checkout-unavailable";
import {
  buildSignedPayState,
  type SignedPayState,
  sealPayState,
} from "@/features/checkout/backend/checkout/pay-state";
import { PayableCheckoutMock } from "@/features/checkout/backend/checkout/payable-checkout.service.mock";
import { buildReservationQuote } from "@/features/checkout/reservation-quote.test-utils";
import { buildCoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import {
  type DiscountAdvertisementInput,
  discountAdvertisementQuoteCodec,
  discountIdSchema,
} from "@/features/discounts/contracts";
import type { DiscountService } from "@/features/discounts/discount.service";
import { DiscountServiceMock } from "@/features/discounts/discount.service.mock";
import { DiscountReleaseGateService } from "@/features/discounts/discount-release-gate.service";
import {
  DiscountAffirmationUnavailableError,
  DiscountCalculationError,
  DiscountProviderError,
} from "@/features/discounts/errors";
import { releaseGateForRunOverFlags } from "@/features/feature-flags/backend/release-cohorts.test-utils";
import type { WorkspaceFeatureFlagService } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { WorkspaceFeatureFlagServiceMock } from "@/features/feature-flags/backend/workspace-feature-flag.service.mock";
import { MeetingRoomReleaseGate } from "@/features/meeting-room/backend/meeting-room-release-gate";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { AdvisoryAvailabilityInventory } from "@/features/reservation/backend/availability-inventory";
import { OvernightStayReleaseGate } from "@/features/reservation/backend/overnight-stay-release-gate";
import {
  AvailabilityQueryInvalid,
  WorkspaceAvailabilityService,
} from "@/features/reservation/backend/workspace-availability.service";
import { payableReservationFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import {
  getWorkspaceAvailabilityRange,
  type MeetingRoomStartTimes,
  type MeetingRoomUnavailableDates,
  type WorkspaceAvailability,
} from "@/features/reservation/workspace-availability";
import { moneyWithValue } from "@/shared/money/money";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import {
  instantStringSchema,
  localDateTimeSchema,
  plainDateStringSchema,
} from "@/shared/utils/temporal";
import {
  answerInEachReleaseCohort,
  type CustomerApiCall,
  currentAccountResolving,
  customerApiRequest,
  expectEachCohortAnsweredAlone,
  inReleaseCohort,
  makeCustomerApiTestServer,
  readInEachReleaseCohort,
  testCustomerEndpointGuards,
} from "./customer-api.test-utils";
import type { CustomerBookingCatalogLayerSet } from "./customer-booking-catalog-layers";

type AvailabilityRequest = Parameters<
  WorkspaceAvailabilityService["Service"]["getAvailability"]
>[0];

const workspaceDateFromToday = (days: number) =>
  getCurrentWorkspaceDate().add({ days }).toString();

const passId = "7d3c23b3-02f6-4e40-830f-79bddf11e4fa";
const unusedOpenSpacePackRows = [[["open-space", 5]], [[0]], [], []];

const passQuoteLayer = async (
  gate = CoworkPassesReleaseGate.fromDecision(true),
  tier:
    | "open-space"
    | "reserved-desk"
    | "reserved-desk-workstation"
    | null = "open-space"
) => {
  const database = await makeRecordingWorkspaceDatabase();
  database.setRows([tier ? [[tier, 5]] : [], [[0]], [], []]);
  const layer = Layer.mergeAll(
    gate,
    database.layer,
    currentAccountResolving((session) => ({
      kind: "unlinked",
      session,
      reviewMarker: "absent",
    }))
  );
  return { database, layer };
};

/** No public sale runs. */
const noSale = ({
  product,
  discountableSubtotal,
}: DiscountAdvertisementInput) =>
  Effect.succeed({
    complete: true,
    quote: discountAdvertisementQuoteCodec.make({
      product,
      discountableSubtotal,
      discounts: [],
      totalDiscount: moneyWithValue(0, discountableSubtotal),
      discountedSubtotal: discountableSubtotal,
    }),
  });

/** Every sale source answers but one, so the prices may miss a sale. */
const incompleteSale = (input: DiscountAdvertisementInput) =>
  noSale(input).pipe(
    Effect.map((discovery) => ({ ...discovery, complete: false }))
  );

const saleDiscountId = Schema.decodeSync(discountIdSchema)("app-sale");

/** A public 10 % sale on every product. */
const tenPercentSale = ({
  product,
  discountableSubtotal,
}: DiscountAdvertisementInput) => {
  const amount = moneyWithValue(
    Math.round(discountableSubtotal.value / 10),
    discountableSubtotal
  );
  const after = moneyWithValue(
    discountableSubtotal.value - amount.value,
    discountableSubtotal
  );
  return Effect.succeed({
    complete: true,
    quote: discountAdvertisementQuoteCodec.make({
      product,
      discountableSubtotal,
      discounts: [
        {
          discount: {
            id: saleDiscountId,
            label: "App sale",
            adjustment: { kind: "percentage", basisPoints: 1000 },
          },
          subtotalBefore: discountableSubtotal,
          amount,
          subtotalAfter: after,
        },
      ],
      totalDiscount: amount,
      discountedSubtotal: after,
    }),
  });
};

/** Anonymous pricing whose sale source answers with `discover`. */
const pricingWith = (
  discoverAdvertisedDiscounts: DiscountService["Service"]["discoverAdvertisedDiscounts"]
) =>
  CheckoutPricingService.Default.pipe(
    Layer.provide(DiscountServiceMock({ discoverAdvertisedDiscounts }))
  );

const emptyInventory = Layer.succeed(AdvisoryAvailabilityInventory, {
  tables: Effect.succeed([]),
  listActiveReservationsOverlapping: () => Effect.succeed([]),
  listLimitations: () => Effect.succeed([]),
});

/** The Pay state's own booking, still held and unpaid. */
const heldBooking = (state: SignedPayState) =>
  payableReservationFixture({ id: state.orderId });

/** Payable checkouts that find every Pay state's own booking with `confirm`. */
const ownBookings = (confirm: Parameters<typeof PayableCheckoutMock>[0]) =>
  Layer.merge(
    PayableCheckoutMock(confirm).pipe(Layer.provide(TestSealedStateKeys)),
    TestSealedStateKeys
  );

/** Availability served by `service`, with no booking of the customer's own. */
const availabilityWith = (
  service: Partial<WorkspaceAvailabilityService["Service"]>
) =>
  Layer.merge(
    Layer.mock(WorkspaceAvailabilityService, service),
    ownBookings((state) =>
      Effect.fail(
        new CheckoutUnavailableError({
          orderId: state.orderId,
          reason: "not_current",
          restartKind: state.reservation.kind,
        })
      )
    )
  );

/** The catalog with prices quoted and no sale running. */
const pricedCatalog = (
  overrides: Partial<CustomerBookingCatalogLayerSet> = {}
): Partial<CustomerBookingCatalogLayerSet> => ({
  pricing: pricingWith(noSale),
  inventory: emptyInventory,
  ...overrides,
});

/** The inventory with Workspace's one office table, which office quotes read. */
const officeInventory = Layer.succeed(AdvisoryAvailabilityInventory, {
  tables: Effect.succeed([
    Schema.decodeSync(DotyposTableSchema)({
      _cloudId: "cloud",
      display: true,
      enabled: true,
      name: "office-1",
      seats: "6",
      id: "office-1",
      tags: ["reservation:office"],
    }),
  ]),
  listActiveReservationsOverlapping: () => Effect.succeed([]),
  listLimitations: () => Effect.succeed([]),
});

const officeOpen: CustomerBookingCatalogLayerSet["releases"] = {
  meetingRoom: MeetingRoomReleaseGate.fromDecision(true),
  office: OfficeReleaseGate.fromDecision(true),
  overnightStay: OvernightStayReleaseGate.fromDecision(false),
  referral: ReferralReleaseGate.fromDecision(false),
};

const providerDown = new DotyposUnavailable({
  operation: "getTables",
  reason: "timeout",
});

describe("listOfferings", () => {
  const listOfferings: CustomerApiCall = {
    method: "GET",
    path: "/booking/offerings?locale=en-US",
  };

  testCustomerEndpointGuards(listOfferings);

  test("lists every offering at its catalog and advertised price", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(customerApiRequest(listOfferings));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.advertisedOn).toBe(workspaceDateFromToday(0));
    expect(body.openingHours).toEqual(expect.any(String));
    expect(
      body.offerings.map(
        (offering: { family: string; tier?: string; duration?: string }) => [
          offering.family,
          offering.tier ?? offering.duration,
        ]
      )
    ).toEqual([
      ["cowork", "open-space"],
      ["cowork", "reserved-desk"],
      ["meeting-room", "hour:1"],
      ["meeting-room", "hour:4"],
      ["meeting-room", "day:1"],
    ]);
    expect(body.offerings[0]).toMatchObject({
      name: "Open Space",
      summary: expect.any(String),
      price: { currency: "CZK" },
      addOns: [{ id: "coffee", included: false }],
    });
    for (const offering of body.offerings) {
      expect(offering.advertisedPrice.price).toEqual(offering.price);
      expect(offering.advertisedPrice.discount.value).toBe(0);
      expect(offering.advertisedPrice).not.toHaveProperty("discounts");
    }
  });

  test("lists a running sale's discounts, which make up the advertised discount", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({
        pricing: pricingWith(tenPercentSale),
        releases: officeOpen,
      }),
    });

    const response = await api.handle(customerApiRequest(listOfferings));

    expect(response.status).toBe(200);
    for (const { advertisedPrice } of (await response.json()).offerings) {
      expect(advertisedPrice.discounts).toEqual([
        {
          discount: {
            id: "app-sale",
            label: "App sale",
            adjustment: { kind: "percentage", basisPoints: 1000 },
          },
          amount: advertisedPrice.discount,
        },
      ]);
    }
  });

  test("advertises each family's bookable dates from the day it prices for", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({ releases: officeOpen }),
    });

    const response = await api.handle(customerApiRequest(listOfferings));

    const body = await response.json();
    const advertisedOn = Temporal.PlainDate.from(body.advertisedOn);
    const monthsByFamily = {
      cowork: 6,
      "meeting-room": 6,
      office: 1,
    } satisfies Record<string, number>;
    expect(
      body.offerings.map((offering: { family: string }) => offering.family)
    ).toContain("office");
    for (const offering of body.offerings) {
      expect(offering.bookableDates).toEqual({
        earliest: body.advertisedOn,
        latest: advertisedOn
          .add({ months: monthsByFamily[offering.family] })
          .toString(),
      });
    }
  });

  test("gives each meeting-room length the room's capacity", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(customerApiRequest(listOfferings));

    const meetingRooms = (await response.json()).offerings.filter(
      (offering: { family: string }) => offering.family === "meeting-room"
    );
    expect(meetingRooms).toHaveLength(3);
    for (const offering of meetingRooms) {
      expect(offering.facts.map((fact: { kind: string }) => fact.kind)).toEqual(
        ["capacity"]
      );
      for (const fact of offering.facts) {
        expect(fact.text).toEqual(expect.any(String));
        expect(fact.text).not.toBe("");
      }
    }
  });

  test("lists the office while office reservations are open", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({ releases: officeOpen }),
    });

    const response = await api.handle(customerApiRequest(listOfferings));

    expect(response.status).toBe(200);
    expect((await response.json()).offerings.at(-1)).toMatchObject({
      family: "office",
      seatPrice: { currency: "CZK" },
      maximumDurationHours: expect.any(Number),
    });
  });

  test("lists the meeting room only while its release gate is open", async () => {
    const families = async (meetingRoomOpen: boolean) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({
          releases: {
            ...officeOpen,
            meetingRoom: MeetingRoomReleaseGate.fromDecision(meetingRoomOpen),
          },
        }),
      });
      const response = await api.handle(customerApiRequest(listOfferings));
      expect(response.status).toBe(200);
      const { offerings } = await response.json();
      return offerings.map(({ family }: { family: string }) => family);
    };

    expect(await families(true)).toEqual([
      "cowork",
      "cowork",
      "meeting-room",
      "meeting-room",
      "meeting-room",
      "office",
    ]);
    expect(await families(false)).toEqual(["cowork", "cowork", "office"]);
  });

  test("advertises 24/7 day hours, and the overnight stay on Open Space and Reserved Desk while it is offered", async () => {
    const coworkOfferings = async (overnightStayOffered: boolean) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({
          releases: {
            ...officeOpen,
            overnightStay:
              OvernightStayReleaseGate.fromDecision(overnightStayOffered),
          },
        }),
      });
      const response = await api.handle(customerApiRequest(listOfferings));
      expect(response.status).toBe(200);
      const { offerings } = await response.json();
      const byTier = (tier: string) =>
        offerings.find((offering: { tier?: string }) => offering.tier === tier);
      return {
        reservedDesk: byTier("reserved-desk"),
        openSpace: byTier("open-space"),
      };
    };

    const offered = await coworkOfferings(true);
    const closed = await coworkOfferings(false);
    for (const tier of ["reservedDesk", "openSpace"] as const) {
      expect(offered[tier].overnightStay).toEqual({
        startTime: "12:00",
        endTime: "12:00",
      });
      expect(offered[tier].dayHours).toEqual({});
      expect(closed[tier]).not.toHaveProperty("overnightStay");
    }
  });

  test("refuses a language the site doesn't speak", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(
      customerApiRequest({
        ...listOfferings,
        path: "/booking/offerings?locale=fr-FR",
      })
    );

    expect(response.status).toBe(400);
  });

  test("keeps every space at its regular price while a sale can't be checked", async () => {
    const listWith = async (discover: Parameters<typeof pricingWith>[0]) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({
          pricing: pricingWith(discover),
          releases: officeOpen,
        }),
      });
      const response = await api.handle(customerApiRequest(listOfferings));
      expect(response.status).toBe(200);
      return await response.json();
    };

    const unchecked = await listWith(incompleteSale);

    expect(
      new Set(
        unchecked.offerings.map(({ family }: { family: string }) => family)
      )
    ).toEqual(new Set(["cowork", "meeting-room", "office"]));
    expect(unchecked).toEqual(await listWith(noSale));
  });

  test("answers unavailable while the sale source can't be read", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({
        // The pricing service declares a provider failure; the sale lookup
        // reports one as an incomplete sale instead.
        pricing: Layer.mock(CheckoutPricingService, {
          quoteAdvertisement: () =>
            Effect.fail(
              new DiscountProviderError({
                reason: "provider_failure",
                message: "Calendar down",
              })
            ),
        }),
      }),
    });

    const response = await api.handle(customerApiRequest(listOfferings));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      _tag: "CustomerServiceUnavailable",
    });
  });

  test("answers unavailable while the sale can't be calculated", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({
        pricing: pricingWith(() =>
          Effect.fail(
            new DiscountCalculationError({
              reason: "currency_mismatch",
              message: "Sale in another currency",
            })
          )
        ),
      }),
    });

    const response = await api.handle(customerApiRequest(listOfferings));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      _tag: "CustomerServiceUnavailable",
    });
  });
});

const testAvailability: WorkspaceAvailability = {
  from: "2026-11-07",
  to: "2026-12-07",
  date: "2026-11-09",
  unavailableDates: ["2026-11-10"],
  reservedDeskWorkstationRequiredDates: [],
  unavailableCoworkTiers: ["reserved-desk"],
  meetingRoomUnavailable: false,
  officeUnavailable: false,
  unavailableMonitorOptions: ["2x32-4k"],
  notices: [
    {
      date: "2026-11-10",
      startsAt: "09:00",
      endsAt: "13:00",
    },
  ],
};

/** How the customer API sends {@link testAvailability}. */
const sentAvailability = {
  ...testAvailability,
  notices: [
    {
      date: "2026-11-10",
      startsAt: "2026-11-10T08:00:00Z",
      endsAt: "2026-11-10T12:00:00Z",
    },
  ],
};

/**
 * A copy of how every app released from 0.1.0 through 0.2.9 reads a notice's
 * time. Installed apps before 0.2.9 never change it, so keep it as it is.
 */
const releasedAppTime = (time: string, locale: string) =>
  new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Prague",
  }).format(new Date(time));

/** A signed cowork pay state, as a client changing that booking sends it. */
const coworkReplacementToken = Effect.runPromise(
  Effect.gen(function* () {
    const reservation = Schema.decodeUnknownSync(
      normalizedCoworkReservationOrderSchema
    )({
      kind: "cowork",
      entryTier: "open-space",
      date: "2099-06-20",
      coffee: false,
      name: "Ada Lovelace",
      email: testEmailAddress("ada"),
      phone: "+420777000111",
    });
    const state = yield* buildSignedPayState({
      locale: "en-US",
      reservation,
      quote: yield* buildCoworkReservationQuote({
        kind: "cowork",
        entryTier: reservation.entryTier,
        date: reservation.date,
        coffee: reservation.coffee,
      }),
      orderId: "reservation-id",
      bookedAt: Schema.decodeUnknownSync(instantStringSchema)(
        "2099-06-01T10:00:00Z"
      ),
      holdExpiresAt: Schema.decodeUnknownSync(instantStringSchema)(
        "2099-06-01T10:10:00Z"
      ),
      checkoutSessionId: "session-id",
    });
    return yield* sealPayState(state);
  }).pipe(Effect.provide(TestSealedStateKeys))
);

describe("getAvailability", () => {
  const getAvailability: CustomerApiCall = {
    method: "GET",
    path: "/booking/availability?kind=cowork&from=2026-11-07&to=2026-12-07&date=2026-11-09&entryTier=reserved-desk",
  };

  testCustomerEndpointGuards(getAvailability);

  test("answers the availability the booking pages read for the same query", async () => {
    const queries: AvailabilityRequest[] = [];
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getAvailability: (input) => {
            queries.push(input);
            return Effect.succeed(testAvailability);
          },
        }),
      },
    });

    const response = await api.handle(
      customerApiRequest({
        ...getAvailability,
        headers: { [customerAvailabilityReplacementHeader]: "not-a-pay-state" },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(sentAvailability);
    expect(queries).toEqual([
      {
        query: {
          kind: "cowork",
          from: "2026-11-07",
          to: "2026-12-07",
          date: "2026-11-09",
          entryTier: "reserved-desk",
        },
        occupancyExclusion: undefined,
      },
    ]);
  });

  // The availability service leaves the date and a notice's summary
  // undefined when the query names no date or the calendar event has no
  // title, as a plain range query does.
  test("answers a range without a date or a notice summary", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getAvailability: () =>
            Effect.succeed({
              ...testAvailability,
              date: undefined,
              notices: [{ ...testAvailability.notices[0], summary: undefined }],
            }),
        }),
      },
    });

    const response = await api.handle(
      customerApiRequest({ method: "GET", path: "/booking/availability" })
    );

    expect(response.status).toBe(200);
    const { date: _date, ...range } = sentAvailability;
    expect(await response.json()).toEqual(range);
  });

  test.each([
    {
      name: "within a winter day",
      notice: { date: "2026-12-24", startsAt: "14:00", endsAt: "17:30" },
      instants: ["2026-12-24T13:00:00Z", "2026-12-24T16:30:00Z"],
      shown: ["14:00", "17:30"],
    },
    {
      name: "within a summer day",
      notice: { date: "2026-07-01", startsAt: "14:00", endsAt: "17:30" },
      instants: ["2026-07-01T12:00:00Z", "2026-07-01T15:30:00Z"],
      shown: ["14:00", "17:30"],
    },
    {
      name: "until a winter midnight, over the year end",
      notice: { date: "2026-12-31", startsAt: "20:00", endsAt: "24:00" },
      instants: ["2026-12-31T19:00:00Z", "2026-12-31T23:00:00Z"],
      shown: ["20:00", "00:00"],
    },
    {
      name: "from a summer midnight",
      notice: { date: "2026-07-01", startsAt: "00:00", endsAt: "12:00" },
      instants: ["2026-06-30T22:00:00Z", "2026-07-01T10:00:00Z"],
      shown: ["00:00", "12:00"],
    },
    {
      name: "over the day the clocks go forward",
      notice: { date: "2027-03-28", startsAt: "00:00", endsAt: "24:00" },
      instants: ["2027-03-27T23:00:00Z", "2027-03-28T22:00:00Z"],
      shown: ["00:00", "00:00"],
    },
    {
      name: "over the day the clocks go back",
      notice: { date: "2026-10-25", startsAt: "00:00", endsAt: "24:00" },
      instants: ["2026-10-24T22:00:00Z", "2026-10-25T23:00:00Z"],
      shown: ["00:00", "00:00"],
    },
  ])(
    "sends notice times released apps can read, $name",
    async ({ notice, instants, shown }) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: {
          availability: availabilityWith({
            getAvailability: () =>
              Effect.succeed({ ...testAvailability, notices: [notice] }),
          }),
        },
      });

      const response = await api.handle(customerApiRequest(getAvailability));
      const { notices } = Schema.decodeUnknownSync(CustomerAvailability)(
        await response.json()
      );

      expect(
        notices.map(({ startsAt, endsAt }) =>
          [startsAt, endsAt].map((time) => releasedAppTime(time, "cs-CZ"))
        )
      ).toEqual([shown]);
      expect(notices).toEqual([
        { date: notice.date, startsAt: instants[0], endsAt: instants[1] },
      ]);
    }
  );

  test("ignores the customer's own booking from the pay state the client sends", async () => {
    const queries: AvailabilityRequest[] = [];
    const lookups: unknown[] = [];
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: Layer.mergeAll(
          Layer.mock(WorkspaceAvailabilityService, {
            getAvailability: (input) => {
              queries.push(input);
              return Effect.succeed(testAvailability);
            },
          }),
          ownBookings((state) =>
            Effect.sync(() => {
              lookups.push(state);
              return heldBooking(state);
            })
          )
        ),
      },
    });

    const response = await api.handle(
      customerApiRequest({
        ...getAvailability,
        headers: {
          [customerAvailabilityReplacementHeader]: await coworkReplacementToken,
        },
      })
    );

    expect(response.status).toBe(200);
    expect(lookups).toEqual([
      expect.objectContaining({
        orderId: "reservation-id",
        checkoutSessionId: "session-id",
      }),
    ]);
    expect(queries.map(({ occupancyExclusion }) => occupancyExclusion)).toEqual(
      [
        {
          dotyposReservationId: "dotypos-reservation-1",
          isPaidNow: expect.anything(),
        },
      ]
    );
  });

  test.each([
    ["an unknown tier", "kind=cowork&entryTier=basic"],
    ["a malformed date", "kind=cowork&from=7.11.2026"],
    ["no seats", "kind=office&seats=0"],
  ])("refuses %s before reading availability", async (_case, query) => {
    const api = makeCustomerApiTestServer();

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: `/booking/availability?${query}`,
      })
    );

    expect(response.status).toBe(400);
  });

  test("checks an overnight stay only while overnight stays are offered", async () => {
    const overnight: CustomerApiCall = {
      ...getAvailability,
      path: `${getAvailability.path}&stay=overnight`,
    };
    const answer = async (overnightStayOffered: boolean) => {
      const queries: AvailabilityRequest[] = [];
      const api = makeCustomerApiTestServer({
        bookingCatalog: {
          availability: availabilityWith({
            getAvailability: (input) => {
              queries.push(input);
              return Effect.succeed(testAvailability);
            },
          }),
          releases: {
            ...officeOpen,
            overnightStay:
              OvernightStayReleaseGate.fromDecision(overnightStayOffered),
          },
        },
      });
      const response = await api.handle(customerApiRequest(overnight));
      return { status: response.status, queries };
    };

    const offered = await answer(true);
    expect(offered.status).toBe(200);
    expect(offered.queries[0]?.query).toMatchObject({
      entryTier: "reserved-desk",
      stay: "overnight",
    });
    const closed = await answer(false);
    expect(closed.status).toBe(400);
    expect(closed.queries).toEqual([]);
  });

  test("refuses a meeting-room interval no booking spans", async () => {
    const api = makeCustomerApiTestServer();

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: "/booking/availability?kind=meeting-room&startsAt=2026-11-09T09:00&endsAt=2026-11-09T11:00",
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      _tag: "CustomerBookingSelectionInvalid",
    });
  });

  test("answers unavailable while Dotypos can't be read", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getAvailability: () => Effect.fail(providerDown),
        }),
      },
    });

    const response = await api.handle(customerApiRequest(getAvailability));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      _tag: "CustomerServiceUnavailable",
    });
  });
});

describe("getMeetingRoomStartTimes", () => {
  const getStartTimes: CustomerApiCall = {
    method: "GET",
    path: "/booking/availability/meeting-room-start-times?date=2026-11-09&duration=hour:4",
  };

  const startTimes: MeetingRoomStartTimes = {
    date: plainDateStringSchema.make("2026-11-09"),
    duration: "hour:4",
    startTimes: [
      {
        startDateTime: localDateTimeSchema.make("2026-11-09T09:00"),
        startsAt: instantStringSchema.make("2026-11-09T08:00:00Z"),
        endsAt: instantStringSchema.make("2026-11-09T12:00:00Z"),
        earlySetupAvailable: true,
      },
    ],
    unavailableStartTimes: [
      {
        startDateTime: localDateTimeSchema.make("2026-11-09T10:00"),
        startsAt: instantStringSchema.make("2026-11-09T09:00:00Z"),
        endsAt: instantStringSchema.make("2026-11-09T13:00:00Z"),
      },
    ],
  };

  testCustomerEndpointGuards(getStartTimes);

  test("answers every free and taken start of the duration on the date", async () => {
    const queries: unknown[] = [];
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getMeetingRoomStartTimes: ({ query }) => {
            queries.push(query);
            return Effect.succeed(startTimes);
          },
        }),
      },
    });

    const response = await api.handle(customerApiRequest(getStartTimes));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(startTimes);
    expect(queries).toEqual([
      {
        kind: "meeting-room",
        mode: "start-times",
        date: "2026-11-09",
        duration: "hour:4",
      },
    ]);
  });

  test.each([
    ["an unknown duration", "date=2026-11-09&duration=hour:2"],
    ["a date that doesn't exist", "date=2026-02-30&duration=hour:1"],
    ["no date", "duration=hour:1"],
  ])("refuses %s", async (_case, query) => {
    const api = makeCustomerApiTestServer();

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: `/booking/availability/meeting-room-start-times?${query}`,
      })
    );

    expect(response.status).toBe(400);
  });

  test("answers unavailable while Dotypos can't be read", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getMeetingRoomStartTimes: () => Effect.fail(providerDown),
        }),
      },
    });

    const response = await api.handle(customerApiRequest(getStartTimes));

    expect(response.status).toBe(503);
  });
});

/** A signed meeting-room pay state, as a client changing that booking sends it. */
const meetingRoomReplacementToken = Effect.runPromise(
  Effect.gen(function* () {
    const reservation = Schema.decodeUnknownSync(reservationOrderSchema("CZ"))({
      kind: "meeting-room",
      duration: { unit: "hour", amount: 1 },
      reservationDate: "2099-06-20",
      startsAt: "2099-06-20T08:00:00Z",
      endsAt: "2099-06-20T09:00:00Z",
      name: "Ada Lovelace",
      email: testEmailAddress("ada"),
      phone: "+420777000111",
    });
    const state = yield* buildSignedPayState({
      locale: "en-US",
      reservation,
      quote: yield* buildReservationQuote(reservation),
      orderId: "reservation-id",
      bookedAt: Schema.decodeUnknownSync(instantStringSchema)(
        "2099-06-01T10:00:00Z"
      ),
      checkoutSessionId: "session-id",
    });
    return yield* sealPayState(state);
  }).pipe(Effect.provide(TestSealedStateKeys))
);

describe("getMeetingRoomUnavailableDates", () => {
  type UnavailableDatesRequest = Parameters<
    WorkspaceAvailabilityService["Service"]["getMeetingRoomUnavailableDates"]
  >[0];

  const getUnavailableDates: CustomerApiCall = {
    method: "GET",
    path: "/booking/availability/meeting-room-dates?from=2026-11-09&to=2026-11-30",
  };

  const calendar: MeetingRoomUnavailableDates = {
    from: plainDateStringSchema.make("2026-11-09"),
    to: plainDateStringSchema.make("2026-11-30"),
    unavailableDates: [plainDateStringSchema.make("2026-11-12")],
    durations: [
      {
        duration: "hour:1",
        unavailableDates: [plainDateStringSchema.make("2026-11-12")],
      },
      {
        duration: "hour:4",
        unavailableDates: [
          plainDateStringSchema.make("2026-11-11"),
          plainDateStringSchema.make("2026-11-12"),
        ],
      },
      {
        duration: "day:1",
        unavailableDates: [
          plainDateStringSchema.make("2026-11-11"),
          plainDateStringSchema.make("2026-11-12"),
        ],
      },
    ],
  };

  testCustomerEndpointGuards(getUnavailableDates);

  test("answers the meeting-room calendar for the range", async () => {
    const requests: UnavailableDatesRequest[] = [];
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getMeetingRoomUnavailableDates: (input) => {
            requests.push(input);
            return Effect.succeed(calendar);
          },
        }),
      },
    });

    const response = await api.handle(customerApiRequest(getUnavailableDates));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(calendar);
    expect(requests).toEqual([
      {
        query: { from: "2026-11-09", to: "2026-11-30" },
        occupancyExclusion: undefined,
      },
    ]);
  });

  test("reads the calendar range from today when the client names none", async () => {
    const requests: UnavailableDatesRequest[] = [];
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getMeetingRoomUnavailableDates: (input) => {
            requests.push(input);
            return Effect.succeed(calendar);
          },
        }),
      },
    });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: "/booking/availability/meeting-room-dates",
      })
    );

    expect(response.status).toBe(200);
    expect(requests.map(({ query }) => query)).toEqual([
      getWorkspaceAvailabilityRange(workspaceDateFromToday(0)),
    ]);
  });

  test.each([
    ["a meeting-room", meetingRoomReplacementToken, ["dotypos-reservation-1"]],
    ["a cowork", coworkReplacementToken, []],
  ])(
    "ignores the hold of %s pay state the client replaces only for a meeting room",
    async (_kind, token, excluded) => {
      const requests: UnavailableDatesRequest[] = [];
      const api = makeCustomerApiTestServer({
        bookingCatalog: {
          availability: Layer.mergeAll(
            Layer.mock(WorkspaceAvailabilityService, {
              getMeetingRoomUnavailableDates: (input) => {
                requests.push(input);
                return Effect.succeed(calendar);
              },
            }),
            ownBookings((state) => Effect.succeed(heldBooking(state)))
          ),
        },
      });

      const response = await api.handle(
        customerApiRequest({
          ...getUnavailableDates,
          headers: { [customerAvailabilityReplacementHeader]: await token },
        })
      );

      expect(response.status).toBe(200);
      expect(
        requests.flatMap(({ occupancyExclusion }) =>
          occupancyExclusion ? [occupancyExclusion.dotyposReservationId] : []
        )
      ).toEqual(excluded);
    }
  );

  test("refuses a range the calendar doesn't cover", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getMeetingRoomUnavailableDates: () =>
            Effect.fail(
              new AvailabilityQueryInvalid({ message: "Range too long" })
            ),
        }),
      },
    });

    const response = await api.handle(customerApiRequest(getUnavailableDates));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      _tag: "CustomerBookingSelectionInvalid",
    });
  });

  test("refuses a malformed date before reading availability", async () => {
    const api = makeCustomerApiTestServer();

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: "/booking/availability/meeting-room-dates?from=9.11.2026",
      })
    );

    expect(response.status).toBe(400);
  });

  test("answers unavailable while Dotypos can't be read", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: {
        availability: availabilityWith({
          getMeetingRoomUnavailableDates: () => Effect.fail(providerDown),
        }),
      },
    });

    const response = await api.handle(customerApiRequest(getUnavailableDates));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      _tag: "CustomerServiceUnavailable",
    });
  });
});

describe("getQuote", () => {
  const quotePath = (query: string) => `/booking/quote?locale=en-US&${query}`;
  const coworkToday = quotePath(
    `family=cowork&tier=open-space&coffee=true&date=${workspaceDateFromToday(1)}`
  );
  const getQuote: CustomerApiCall = { method: "GET", path: coworkToday };

  testCustomerEndpointGuards(getQuote);

  test.each([
    { reason: "all entries committed", rows: [[["open-space", 5]], [[5]]] },
    {
      reason: "a claim on the selected date",
      rows: [[["open-space", 5]], [[0]], [["another-reservation"]]],
    },
    {
      reason: "same-tier Unlimited coverage",
      rows: [[["open-space", 5]], [[0]], [], [["open-space"]]],
    },
  ])("refuses to sign a quote with $reason", async ({ rows }) => {
    const { database, layer } = await passQuoteLayer();
    database.setRows([...rows]);
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({ entryPackQuote: layer }),
    });
    const response = await api.handle(
      customerApiRequest({
        ...getQuote,
        path: `${getQuote.path}&passId=${passId}`,
      })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      _tag: "CustomerSelectionUnavailable",
      reason: "availability_changed",
      entryPackUnavailable: true,
    });
    expect(database.statements).toHaveLength(rows.length);
  });

  test("quotes the selection with its summary and the signed quote checkout starts from", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(customerApiRequest(getQuote));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.family).toBe("cowork");
    expect(body.total.currency).toBe("CZK");
    expect(body.total).toEqual(body.regularPrice);
    expect(body.discount.value).toBe(0);
    expect(Temporal.Instant.from(body.quotedAt)).toBeInstanceOf(
      Temporal.Instant
    );
    expect(body.summary.total).toEqual(body.total);
    expect(body.summary.vatStatus).toBe(
      workspaceSiteConstants.company.vatStatus
    );
    expect(
      body.summary.sections.flatMap(({ items }: { items: { key: string }[] }) =>
        items.map(({ key }) => key)
      )
    ).toEqual(["product:cowork:open-space", "addon:coffee", "total:final"]);
    const selection = new URL(
      body.websiteSelectionPath,
      "https://workspace.example"
    );
    expect(selection.pathname).toBe("/en-US/reservation/cowork");
    expect(selection.searchParams.get("date")).toBe(workspaceDateFromToday(1));
    expect(selection.searchParams.get("entryTier")).toBe("open-space");
    expect(selection.searchParams.get("coffee")).toBe("true");
    expect(selection.searchParams.has("advertisedPriceToken")).toBe(false);
    expect(body.advertisedPriceToken).toEqual(expect.any(String));
    expect(body.advertisedPriceToken.length).toBeGreaterThan(0);
  });

  test.each([
    { coffee: false, total: 0 },
    { coffee: true, total: 5_000 },
  ])("quotes an Entry pack with coffee=$coffee", async ({ coffee, total }) => {
    const { database, layer } = await passQuoteLayer();
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({ entryPackQuote: layer }),
    });
    const date = workspaceDateFromToday(1);

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=cowork&tier=open-space&coffee=${coffee}&date=${date}&passId=${passId}`
        ),
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.websiteSelectionPath).toBeUndefined();
    expect(body.total).toMatchObject({ currency: "CZK", value: total });
    expect(body.summary.total).toEqual(body.total);
    expect(database.statements[0]?.params).toEqual(
      expect.arrayContaining([passId, testCustomerSession.accountId, date])
    );
    const advertisement = await Effect.runPromise(
      openAdvertisedPriceState(body.advertisedPriceToken).pipe(
        Effect.provide(TestSealedStateKeys)
      )
    );
    expect(advertisement).toMatchObject({
      quote: { entryPack: { passId, tier: "open-space" } },
    });
  });

  test.each([
    CoworkPassesReleaseGate.fromDecision(false),
    CoworkPassesReleaseGate.Default.pipe(
      Layer.provide(
        WorkspaceFeatureFlagServiceMock({
          isEnabled: () =>
            Effect.fail(
              new PostHogFeatureFlagEvaluationError({
                message: "Test flag evaluation unavailable",
                cause: undefined,
              })
            ),
        })
      )
    ),
  ])(
    "refuses a funded quote without reading a pass while the release is closed or unavailable",
    async (gate) => {
      const { database, layer } = await passQuoteLayer(gate);
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({ entryPackQuote: layer }),
      });

      const response = await api.handle(
        customerApiRequest({
          ...getQuote,
          path: `${getQuote.path}&passId=${passId}`,
        })
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        _tag: "CustomerSelectionUnavailable",
        reason: "availability_changed",
        entryPackUnavailable: true,
      });
      expect(database.statements).toEqual([]);
    }
  );

  test.each([
    { tier: null, selection: "tier=open-space", reason: "unowned pack" },
    {
      tier: "reserved-desk",
      selection: "tier=open-space",
      reason: "different tier",
    },
    {
      tier: "reserved-desk-workstation",
      selection: "tier=reserved-desk",
      reason: "missing workstation",
    },
  ] as const)(
    "refuses a funded quote for $reason",
    async ({ tier, selection }) => {
      const { layer } = await passQuoteLayer(
        CoworkPassesReleaseGate.fromDecision(true),
        tier
      );
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({ entryPackQuote: layer }),
      });
      const response = await api.handle(
        customerApiRequest({
          method: "GET",
          path: quotePath(
            `family=cowork&${selection}&date=${workspaceDateFromToday(1)}&passId=${passId}`
          ),
        })
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        _tag: "CustomerSelectionUnavailable",
        reason: "availability_changed",
        entryPackUnavailable: true,
      });
    }
  );

  test("refuses a funded overnight quote while overnight stays are closed", async () => {
    const { database, layer } = await passQuoteLayer(
      CoworkPassesReleaseGate.fromDecision(true),
      "reserved-desk"
    );
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({ entryPackQuote: layer }),
    });
    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=cowork&tier=reserved-desk&stay=overnight&date=${workspaceDateFromToday(1)}&passId=${passId}`
        ),
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      _tag: "CustomerBookingSelectionInvalid",
      field: "stay",
    });
    expect(database.statements).toEqual([]);
  });

  test("itemizes a sale on the discounted line", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({ pricing: pricingWith(tenPercentSale) }),
    });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=meeting-room&duration=hour:1&startTime=10:00&date=${workspaceDateFromToday(2)}`
        ),
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.discount.value).toBeGreaterThan(0);
    expect(body.total.value).toBe(
      body.regularPrice.value - body.discount.value
    );
    const [product] = body.summary.sections[0].items;
    expect(Object.keys(product).toSorted()).toEqual([
      "amount",
      "discounts",
      "key",
      "originalAmount",
    ]);
    expect(product.key).toStartWith("product:meeting-room:");
    expect(product.originalAmount).toEqual(body.regularPrice);
    expect(product.discounts).toEqual([
      {
        discount: {
          id: "app-sale",
          label: "App sale",
          adjustment: { kind: "percentage", basisPoints: 1000 },
        },
        amount: body.discount,
      },
    ]);
  });

  test("lists the early setup a meeting-room quote asks for: in before the start, free", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });
    const date = workspaceDateFromToday(2);

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=meeting-room&duration=hour:1&startTime=10:00&date=${date}&earlySetup=true`
        ),
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    const [product] = body.summary.sections[0].items;
    const prefill = new URL(
      body.websiteSelectionPath,
      "https://workspace.example"
    );
    expect(prefill.pathname).toBe("/en-US/reservation/meeting-room");
    expect(prefill.searchParams.get("earlySetup")).toBe("true");
    expect(prefill.searchParams.get("startDateTime")).toBe(`${date}T10:00`);
    expect(product.earlySetup.amount).toEqual({ ...body.total, value: 0 });
    expect(
      Temporal.Instant.from(product.earlySetup.startsAt).epochMilliseconds
    ).toBe(
      Temporal.PlainDateTime.from(`${date}T09:45`)
        .toZonedDateTime("Europe/Prague")
        .toInstant().epochMilliseconds
    );
    expect(body.total).toEqual(body.regularPrice);
    expect(body.summary.total).toEqual(body.total);
  });

  test("lists no early setup the quote doesn't ask for", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=meeting-room&duration=hour:1&startTime=10:00&date=${workspaceDateFromToday(2)}&earlySetup=false`
        ),
      })
    );

    expect(response.status).toBe(200);
    const [product] = (await response.json()).summary.sections[0].items;
    expect(product).not.toHaveProperty("earlySetup");
  });

  test.each([
    {
      family: "cowork",
      query: `family=cowork&tier=open-space&date=${workspaceDateFromToday(2)}`,
    },
    {
      family: "office",
      query: `family=office&seats=1&date=${workspaceDateFromToday(2)}`,
    },
  ])("refuses early setup for $family, which has none", async ({ query }) => {
    const quote = (suffix = "") =>
      makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({
          releases: officeOpen,
          inventory: officeInventory,
        }),
      }).handle(
        customerApiRequest({ method: "GET", path: quotePath(query + suffix) })
      );

    expect((await quote()).status).toBe(200);
    const response = await quote("&earlySetup=true");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      _tag: "CustomerBookingSelectionInvalid",
      field: "earlySetup",
    });
  });

  test("gives an office line the daily rates its access and seats count", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({
        releases: officeOpen,
        inventory: officeInventory,
      }),
    });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=office&seats=2&date=${workspaceDateFromToday(1)}&endDate=${workspaceDateFromToday(3)}`
        ),
      })
    );

    expect(response.status).toBe(200);
    const [product] = (await response.json()).summary.sections[0].items;
    expect(product.dayCount).toBe(3);
    expect(product.dailyAccessRate.value * product.dayCount).toBe(
      product.accessAmount.value
    );
    expect(product.dailySeatRate.value * product.dayCount).toBe(
      product.seatAmount.value
    );
  });

  test("names the field a family needs", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(`family=cowork&date=${workspaceDateFromToday(1)}`),
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      _tag: "CustomerBookingSelectionInvalid",
      field: "tier",
    });
  });

  test("refuses a date that doesn't exist", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath("family=cowork&tier=open-space&date=2026-02-30"),
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      _tag: "CustomerBookingSelectionInvalid",
      field: "date",
    });
  });

  test.each([
    ["cowork", "family=cowork&tier=reserved-desk"],
    ["meeting-room", "family=meeting-room&duration=hour:1&startTime=10:00"],
    ["office", "family=office&seats=2"],
  ])(
    "quotes the last %s date the offerings advertise and refuses the next",
    async (family, selection) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({
          releases: officeOpen,
          inventory: officeInventory,
        }),
      });
      const offerings = await (
        await api.handle(
          customerApiRequest({
            method: "GET",
            path: "/booking/offerings?locale=en-US",
          })
        )
      ).json();
      const { latest } = offerings.offerings.find(
        (offering: { family: string }) => offering.family === family
      ).bookableDates;
      const quoteOn = (date: string) =>
        api.handle(
          customerApiRequest({
            method: "GET",
            path: quotePath(`${selection}&date=${date}`),
          })
        );

      expect((await quoteOn(latest)).status).toBe(200);
      const refused = await quoteOn(
        Temporal.PlainDate.from(latest).add({ days: 1 }).toString()
      );
      expect(refused.status).toBe(422);
      expect(await refused.json()).toEqual({
        _tag: "CustomerBookingDateOutOfRange",
        earliest: expect.any(String),
        latest,
      });
    }
  );

  test("totals the office seats for the days booked on the office line", async () => {
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({
        releases: officeOpen,
        inventory: officeInventory,
      }),
    });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=office&seats=3&date=${workspaceDateFromToday(1)}&endDate=${workspaceDateFromToday(2)}`
        ),
      })
    );

    expect(response.status).toBe(200);
    const [officeLine] = (await response.json()).summary.sections[0].items;
    expect(officeLine).toMatchObject({ dayCount: 2, seats: 3 });
    expect(officeLine.seatsAmount).toEqual({
      ...officeLine.seatAmount,
      value: officeLine.seatAmount.value * 3,
    });
    expect(officeLine.accessAmount.value + officeLine.seatsAmount.value).toBe(
      officeLine.amount.value
    );
  });

  test("tells the client which dates can be booked", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=cowork&tier=open-space&date=${workspaceDateFromToday(-1)}`
        ),
      })
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      _tag: "CustomerBookingDateOutOfRange",
      earliest: expect.any(String),
      latest: expect.any(String),
    });
  });

  test("answers the office as unavailable while office reservations are closed", async () => {
    const api = makeCustomerApiTestServer({ bookingCatalog: pricedCatalog() });

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=office&seats=2&date=${workspaceDateFromToday(1)}`
        ),
      })
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      _tag: "CustomerOfferingUnavailable",
      family: "office",
    });
  });

  test.each([
    ["cowork", "family=cowork&tier=open-space&coffee=true"],
    ["meeting-room", "family=meeting-room&duration=hour:1&startTime=10:00"],
    ["office", "family=office&seats=2"],
  ])(
    "quotes %s at its regular price while a sale can't be checked",
    async (family, selection) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({
          pricing: pricingWith(incompleteSale),
          releases: officeOpen,
          inventory: officeInventory,
        }),
      });

      const response = await api.handle(
        customerApiRequest({
          method: "GET",
          path: quotePath(`${selection}&date=${workspaceDateFromToday(1)}`),
        })
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.family).toBe(family);
      expect(body.total).toEqual(body.regularPrice);
      expect(body.total.value).toBeGreaterThan(0);
      expect(body.discount.value).toBe(0);
      expect(body.summary.total).toEqual(body.total);
      const advertisement = await Effect.runPromise(
        openAdvertisedPriceState(body.advertisedPriceToken).pipe(
          Effect.provide(TestSealedStateKeys)
        )
      );
      expect(advertisement).toMatchObject({
        quote: { payment: { expectedPrice: body.total, discounts: [] } },
      });
    }
  );

  test("lets a pass holder list and quote a cowork day while a sale can't be checked", async () => {
    const { layer } = await passQuoteLayer();
    const api = makeCustomerApiTestServer({
      bookingCatalog: pricedCatalog({
        pricing: pricingWith(incompleteSale),
        entryPackQuote: layer,
      }),
    });

    const listed = await api.handle(
      customerApiRequest({
        method: "GET",
        path: "/booking/offerings?locale=en-US",
      })
    );
    const quoted = await api.handle(
      customerApiRequest({
        method: "GET",
        path: quotePath(
          `family=cowork&tier=open-space&coffee=false&date=${workspaceDateFromToday(1)}&passId=${passId}`
        ),
      })
    );

    expect(listed.status).toBe(200);
    expect(quoted.status).toBe(200);
    expect((await quoted.json()).total.value).toBe(0);
  });

  test.each([
    [
      "an unknown Calendar discount",
      new DiscountAffirmationUnavailableError({
        message: "unknown discount",
        discountIds: [],
      }),
    ],
    [
      "a sale source that can't be read",
      new DiscountProviderError({
        reason: "provider_failure",
        message: "Calendar down",
      }),
    ],
  ])(
    "answers %s as retryable unavailable, never as a changed price",
    async (_case, failure) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: pricedCatalog({
          // The pricing service declares these; the sale lookup doesn't.
          pricing: Layer.mock(CheckoutPricingService, {
            quoteAdvertisement: () => Effect.fail(failure),
          }),
        }),
      });

      const response = await api.handle(customerApiRequest(getQuote));

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        _tag: "CustomerServiceUnavailable",
      });
    }
  );
});

describe("listLegalDocuments", () => {
  const listLegalDocuments: CustomerApiCall = {
    method: "GET",
    path: "/booking/legal-documents?locale=cs-CZ",
  };

  testCustomerEndpointGuards(listLegalDocuments);

  test("lists the documents a payment accepts, at their current versions", async () => {
    const api = makeCustomerApiTestServer();

    const response = await api.handle(customerApiRequest(listLegalDocuments));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      documents: listPaymentSubmitDocuments(
        getPublishedPaymentDocuments("cs-CZ", false)
      ),
    });
  });

  test.each(["cs-CZ", "en-US"] as const)(
    "lists the %s documents that cover automatic renewal once it is offered",
    async (locale) => {
      const api = makeCustomerApiTestServer({
        bookingCatalog: {
          paymentDocuments: publishedPaymentDocuments(
            CoworkUnlimitedAutoRenewalReleaseGate.fromDecision(true)
          ),
        },
      });

      const response = await api.handle(
        customerApiRequest({
          method: "GET",
          path: `/booking/legal-documents?locale=${locale}`,
        })
      );

      expect(await response.json()).toEqual({
        documents: listPaymentSubmitDocuments(
          getPublishedPaymentDocuments(locale, true)
        ),
      });
    }
  );

  test("refuses a language the site doesn't speak", async () => {
    const api = makeCustomerApiTestServer();

    const response = await api.handle(
      customerApiRequest({
        method: "GET",
        path: "/booking/legal-documents?locale=fr-FR",
      })
    );

    expect(response.status).toBe(400);
  });
});

describe("overlapping requests in different release cohorts", () => {
  /**
   * The catalog with every release gate decided over `featureFlags`: the
   * office's and the referral program's, and the discount gates under
   * pricing, which run a 10 % sale while calendar sales are released.
   */
  const catalogDecidedOver = (
    featureFlags: Layer.Layer<WorkspaceFeatureFlagService>
  ): Partial<CustomerBookingCatalogLayerSet> => ({
    pricing: CheckoutPricingService.Default.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.map(DiscountReleaseGateService, (gates) =>
            DiscountServiceMock({
              discoverAdvertisedDiscounts: (input) =>
                gates
                  .evaluate({ operation: "discover_advertised_discounts" })
                  .pipe(
                    Effect.flatMap(({ calendarSales }) =>
                      calendarSales ? tenPercentSale(input) : noSale(input)
                    )
                  ),
            })
          )
        ).pipe(
          Layer.provide(DiscountReleaseGateService.Default),
          Layer.provide(featureFlags)
        )
      )
    ),
    inventory: emptyInventory,
    releases: {
      meetingRoom: releaseGateForRunOverFlags(
        MeetingRoomReleaseGate,
        featureFlags
      ),
      office: releaseGateForRunOverFlags(OfficeReleaseGate, featureFlags),
      overnightStay: OvernightStayReleaseGate.fromDecision(false),
      referral: releaseGateForRunOverFlags(ReferralReleaseGate, featureFlags),
    },
  });

  const serve = (featureFlags: Layer.Layer<WorkspaceFeatureFlagService>) =>
    makeCustomerApiTestServer({
      bookingCatalog: catalogDecidedOver(featureFlags),
    });

  test("lists the offerings and their sale prices each request's own cohort sees", async () => {
    const listOfferings: CustomerApiCall = {
      method: "GET",
      path: "/booking/offerings?locale=en-US",
    };

    expectEachCohortAnsweredAlone(
      await answerInEachReleaseCohort({
        serve,
        send: (cohort) =>
          customerApiRequest(inReleaseCohort(listOfferings, cohort)),
      })
    );
  });

  test("quotes each request's selection with the sale its own cohort sees", async () => {
    const getQuote: CustomerApiCall = {
      method: "GET",
      path: `/booking/quote?locale=en-US&family=meeting-room&duration=hour:1&startTime=10:00&date=${workspaceDateFromToday(2)}`,
    };

    expectEachCohortAnsweredAlone(
      await readInEachReleaseCohort({
        serve,
        send: (cohort) => customerApiRequest(inReleaseCohort(getQuote, cohort)),
        // The quote's time and signed token differ between any two quotes.
        answer: async (response) => {
          const { total, regularPrice, discount } = await response.json();
          return { status: response.status, total, regularPrice, discount };
        },
      })
    );
  });

  test("funds quotes only within the request's own passes release cohort", async () => {
    const fixture = await passQuoteLayer();
    fixture.database.setRows([
      ...unusedOpenSpacePackRows,
      ...unusedOpenSpacePackRows,
    ]);
    const getQuote: CustomerApiCall = {
      method: "GET",
      path: `/booking/quote?locale=en-US&family=cowork&tier=open-space&date=${workspaceDateFromToday(1)}&passId=${passId}`,
    };
    const answers = await readInEachReleaseCohort({
      serve: (flags) =>
        makeCustomerApiTestServer({
          bookingCatalog: {
            ...catalogDecidedOver(flags),
            entryPackQuote: Layer.merge(
              fixture.layer,
              releaseGateForRunOverFlags(CoworkPassesReleaseGate, flags)
            ),
          },
        }),
      send: (cohort) => customerApiRequest(inReleaseCohort(getQuote, cohort)),
      answer: async (response) => ({ status: response.status }),
    });
    expect(answers.alone).toEqual({
      open: { status: 200 },
      closed: { status: 409 },
    });
    expectEachCohortAnsweredAlone(answers);
  });
});
