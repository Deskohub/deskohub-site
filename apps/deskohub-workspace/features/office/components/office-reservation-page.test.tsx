import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type {
  AdvertisedPriceRequest,
  OfficeAdvertisedPriceRequest,
  PreloadedAdvertisedPrice,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { normalizedOfficeReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import {
  getOfficeOfferAdvertisedPriceRequest,
  getOfficeSeatAdvertisedPriceRequests,
} from "@deskohub/workspace-domain/features/reservation/office-advertised-price";
import type { NormalizedOfficeReservationOrder } from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { Effect } from "effect";
import { advertiseOffice } from "@/features/reservation/advertised-price.test-utils";
import { recordReservationPagePreloads } from "@/features/reservation/backend/reservation-page-preloads.service.mock";
import { officeReservationKind } from "@/features/reservation/reservation-kind";
import { getOfficeAvailabilityQuery } from "@/features/reservation/workspace-availability";

mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));

const loadOfficeReservationSeatCapacity = mock(() => Promise.resolve(5));
mock.module(
  "@/features/office/backend/office-reservation-capacity.server",
  () => ({ loadOfficeReservationSeatCapacity })
);

const { officeReservationPage } = await import("./office-reservation-page");

const officeRequestsOf = (
  requests: ReadonlyArray<AdvertisedPriceRequest>
): ReadonlyArray<OfficeAdvertisedPriceRequest> =>
  requests.flatMap(({ reservation, ...request }) =>
    reservation.kind === officeReservationKind
      ? [{ ...request, reservation }]
      : []
  );

// Each request preloads at the price the server advertises for it.
const loadAdvertisedPrices = mock(
  (
    requests: ReadonlyArray<AdvertisedPriceRequest>
  ): Effect.Effect<ReadonlyArray<PreloadedAdvertisedPrice>> =>
    Effect.succeed(
      officeRequestsOf(requests).map((request) => advertiseOffice(request))
    )
);
const recordEveryPricePreload = () =>
  recordReservationPagePreloads({ advertisedPrices: loadAdvertisedPrices });
let preloads = recordEveryPricePreload();

type OfficePageRequest = Parameters<
  typeof officeReservationPage.loadContent
>[0];

/** The content the page renders: its structured data and form. */
const loadOfficeReservationContent = async ({
  checkoutAccount = { status: "signed-out" },
  initialReservation,
  replacementToken = "signed-replacement-token",
  ...request
}: Omit<OfficePageRequest, "checkoutAccount"> & {
  readonly checkoutAccount?: OfficePageRequest["checkoutAccount"];
  readonly initialReservation?: NormalizedOfficeReservationOrder;
  readonly replacementToken?: string;
}) => {
  const content = await Effect.runPromise(
    officeReservationPage
      .loadContent({
        checkoutAccount,
        ...request,
        ...(initialReservation && {
          restoredReservation: {
            replacementToken,
            reservation: initialReservation,
          },
        }),
      })
      .pipe(Effect.provide(preloads.layer))
  );
  if (content.kind !== "form") throw new Error("Expected the reservation form");
  return content;
};

/** The form the page renders beside its structured data. */
const renderOfficeReservationForm = async (
  input: Parameters<typeof loadOfficeReservationContent>[0]
) => (await loadOfficeReservationContent(input)).form;

beforeEach(() => {
  mock.clearAllMocks();
  preloads = recordEveryPricePreload();
});

test("prefills safe office shape on a fresh date and quote", async () => {
  const originalNow = Temporal.Now.instant;
  Temporal.Now.instant = () => Temporal.Instant.from("2099-07-30T13:01:00Z");

  try {
    const form = await renderOfficeReservationForm({
      locale: "en-US",
      pageData: 5,
      searchParams: { dayCount: "3", seats: "4" },
    });

    expect(form.initialValues).toMatchObject({
      startsOn: "2099-07-30",
      dayCount: 3,
      seats: 4,
      name: "",
      email: "",
      phone: "",
    });
    // The page shell loads the capacity alongside the existing customer.
    expect(loadOfficeReservationSeatCapacity).not.toHaveBeenCalled();
    expect(preloads.advertisedPriceRequests[0]).toEqual([
      ...getOfficeSeatAdvertisedPriceRequests({
        locale: "en-US",
        seatCapacity: 5,
        startsOn: "2099-07-30",
        endsOn: "2099-08-01",
      }),
      getOfficeOfferAdvertisedPriceRequest({
        date: "2099-07-30",
        locale: "en-US",
      }),
    ]);
    expect(preloads.advertisedPriceRequests[0]).toContainEqual({
      locale: "en-US",
      reservation: {
        kind: "office",
        details: {
          kind: "office",
          startsOn: "2099-07-30",
          endsOn: "2099-08-01",
          seats: 4,
        },
      },
    });
    expect(form.initialAdvertisedPrices).toHaveLength(6);
    expect(preloads.availabilityPreloads[0]).toEqual({
      queries: [getOfficeAvailabilityQuery("2099-07-30")],
      replacementToken: undefined,
    });
    expect(form.initialAvailability?.map(({ query }) => query)).toEqual([
      getOfficeAvailabilityQuery("2099-07-30"),
    ]);
  } finally {
    Temporal.Now.instant = originalNow;
  }
});

test("keys the preloaded availability to the Prague date near midnight", async () => {
  const originalNow = Temporal.Now.instant;
  Temporal.Now.instant = () => Temporal.Instant.from("2099-07-30T22:30:00Z");

  try {
    const form = await renderOfficeReservationForm({
      locale: "en-US",
      pageData: 5,
      searchParams: {},
    });

    expect(form.today).toBe("2099-07-31");
    expect(preloads.availabilityPreloads[0]).toEqual({
      queries: [getOfficeAvailabilityQuery("2099-07-31")],
      replacementToken: undefined,
    });
    expect(preloads.availabilityPreloads[0].queries[0]?.from).toBe(
      "2099-07-31"
    );
  } finally {
    Temporal.Now.instant = originalNow;
  }
});

describe("a signed restoration", () => {
  const evaEmail = testEmailAddress("eva");
  const restoredReservation = normalizedOfficeReservationOrderSchema.make({
    kind: "office",
    startsOn: "2099-08-04",
    endsOn: "2099-08-05",
    seats: 2,
    name: "Eva Svobodová",
    email: evaEmail,
    phone: "+420777777777",
    billing: { purpose: "personal", invoice: "none" },
  });
  const renderRestored = async (searchParams: Record<string, string>) => {
    const originalNow = Temporal.Now.instant;
    Temporal.Now.instant = () => Temporal.Instant.from("2099-07-30T13:01:00Z");
    try {
      return await renderOfficeReservationForm({
        initialReservation: restoredReservation,
        locale: "en-US",
        pageData: 5,
        replacementToken: "restored-pay-state",
        searchParams: { payState: "restored-pay-state", ...searchParams },
      });
    } finally {
      Temporal.Now.instant = originalNow;
    }
  };

  test("restores the signed office reservation into the form", async () => {
    const form = await renderRestored({});

    expect(form.initialValues).toMatchObject({
      startsOn: "2099-08-04",
      dayCount: 2,
      seats: 2,
      name: "Eva Svobodová",
      email: evaEmail,
    });
  });

  test("reopens the selection edited after returning from Pay with the restored checkout", async () => {
    const form = await renderRestored({
      dayCount: "3",
      seats: "4",
      startsOn: "2099-08-10",
    });

    expect(form.initialValues).toMatchObject({
      startsOn: "2099-08-10",
      dayCount: 3,
      seats: 4,
      name: "Eva Svobodová",
      email: evaEmail,
    });
    expect(form.replacementToken).toBe("restored-pay-state");
    expect(preloads.availabilityPreloads[0]).toMatchObject({
      replacementToken: "restored-pay-state",
    });
  });
});
