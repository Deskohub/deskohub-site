import { describe, expect, test } from "bun:test";
import type { CustomerOffering } from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import { makeFakeCustomerData } from "../../customer-api/testing/customer-data-test-registry";
import { bookingPreselectionKey } from "../booking-preselection";
import {
  bookingAvailabilityAtom,
  bookingOfferingsAtom,
  bookingQuoteAtom,
} from "../data/booking-queries";
import {
  type CoworkDraft,
  coworkAvailabilityQueries,
  coworkBookableDates,
  defaultCoworkDraft,
  offeredCoworkTiers,
  selectCoworkDate,
  selectCoworkStay,
  selectCoworkTier,
} from "../selection/cowork-selection";
import { fakeBooking } from "../testing/fake-booking-api";
import { withReservedDeskOvernightStay } from "../testing/sample-booking-catalog";
import { checkoutRequestOf } from "./booking-family-view";
import { coworkBookingModel, openingCoworkDraft } from "./cowork-booking-model";
import { settledValue } from "./testing/settled-value";

const now = new Date();

/** The drafted tier's bookable dates, as the cowork screen reads them. */
const bookableDatesOf = (
  offerings: ReadonlyArray<CustomerOffering>,
  draft: CoworkDraft
) =>
  coworkBookableDates(
    Option.getOrThrow(offeredCoworkTiers(offerings)),
    draft.tier
  );

/** The model once every availability read of the draft has settled. */
const settledModel = async (
  registry: AtomRegistry.AtomRegistry,
  draft: CoworkDraft
) => {
  const catalog = await settledValue(registry, bookingOfferingsAtom("en-US"));
  const bookableDates = bookableDatesOf(catalog.offerings, draft);
  const queries = coworkAvailabilityQueries(draft, bookableDates);
  const read = (query: (typeof queries)["range"]) =>
    settledValue(registry, bookingAvailabilityAtom({ query }));
  const availability = {
    range: Option.some(await read(queries.range)),
    selection: Option.isSome(queries.selection)
      ? Option.some(await read(queries.selection.value))
      : Option.none(),
    workstationRequirement: Option.isSome(queries.workstationRequirement)
      ? Option.some(await read(queries.workstationRequirement.value))
      : Option.none(),
  };
  return coworkBookingModel({
    draft,
    now,
    offerings: catalog.offerings,
    bookableDates,
    availability,
  });
};

const setup = async () => {
  const data = makeFakeCustomerData("linked");
  const booking = fakeBooking(data.workspace);
  const catalog = await settledValue(
    data.registry,
    bookingOfferingsAtom("en-US")
  );
  // Tomorrow, so the same-day Open Space cutoff never applies.
  const draft = selectCoworkDate(
    defaultCoworkDraft(catalog.offerings),
    booking.dateIn(1)
  );
  return { ...data, booking, draft };
};

describe("coworkBookingModel", () => {
  test("an available day continues to checkout with its quote", async () => {
    const { registry, draft } = await setup();

    const model = await settledModel(registry, draft);
    const quote = await settledValue(
      registry,
      bookingQuoteAtom(Option.getOrThrow(model.quotable), "en-US")
    );

    expect(model.enablement.blockers).toEqual([]);
    expect(
      checkoutRequestOf({
        locale: "en-US",
        selection: model.selection,
        blockers: model.enablement.blockers,
        quote: Option.some(quote),
      })
    ).toEqual(
      Option.some({
        _tag: "Booking",
        locale: "en-US",
        selection: Option.getOrThrow(model.selection),
        advertisedPriceToken: quote.advertisedPriceToken,
        quote: {
          summary: quote.summary,
          regularPrice: quote.regularPrice,
          websiteSelectionPath: undefined,
        },
      })
    );
  });

  test("a day nothing can be booked on is shown taken and isn't quoted", async () => {
    const { registry, booking, draft } = await setup();
    const taken = booking.unavailableDates[0] ?? "";

    const model = await settledModel(registry, selectCoworkDate(draft, taken));

    expect(model.enablement.dates.unavailable.has(taken)).toBe(true);
    expect(model.enablement.blockers.map(({ _tag }) => _tag)).toContain(
      "OfferUnavailable"
    );
    expect(model.quotable).toEqual(Option.none());
  });

  test("a Reserved Desk day without bare desks gets a free workstation, then reads its availability", async () => {
    const { registry, booking, draft } = await setup();
    const reservedDesk = {
      ...selectCoworkTier(draft, "reserved-desk"),
      date: Option.some(booking.workstationRequiredDates[0] ?? ""),
    };

    const fitted = await settledModel(registry, reservedDesk);

    expect(Option.getOrThrow(fitted.draft.workstation).origin).toBe(
      "requirement"
    );
    // The fitted selection's own availability hasn't been read yet.
    expect(fitted.enablement.blockers.map(({ _tag }) => _tag)).toEqual([
      "AvailabilityPending",
    ]);

    const settled = await settledModel(registry, fitted.draft);

    expect(settled.draft).toBe(fitted.draft);
    expect(settled.enablement.blockers).toEqual([]);
    expect(Option.getOrThrow(settled.selection).monitorOption).toBe(
      Option.getOrThrow(fitted.draft.workstation).option
    );
  });

  test("a draft without a date asks for one and isn't quoted", async () => {
    const { registry } = await setup();
    const catalog = await settledValue(registry, bookingOfferingsAtom("en-US"));
    const draft = defaultCoworkDraft(catalog.offerings);

    const model = await settledModel(registry, draft);

    expect(model.enablement.blockers.map(({ _tag }) => _tag)).toEqual([
      "DateRequired",
    ]);
    expect(model.selection).toEqual(Option.none());
    expect(model.quotable).toEqual(Option.none());
  });

  test("waits for availability before continuing", async () => {
    const { registry, draft } = await setup();
    const catalog = await settledValue(registry, bookingOfferingsAtom("en-US"));

    const model = coworkBookingModel({
      draft,
      now,
      offerings: catalog.offerings,
      bookableDates: bookableDatesOf(catalog.offerings, draft),
      availability: {
        range: Option.none(),
        selection: Option.none(),
        workstationRequirement: Option.none(),
      },
    });

    expect(model.enablement.blockers.map(({ _tag }) => _tag)).toEqual([
      "AvailabilityPending",
    ]);
    expect(model.quotable).toEqual(model.selection);
  });
});

describe("openingCoworkDraft", () => {
  const opening = async () => {
    const { registry, booking } = await setup();
    const { offerings } = await settledValue(
      registry,
      bookingOfferingsAtom("en-US")
    );
    const booked = {
      selection: {
        family: "cowork" as const,
        date: booking.dateIn(2),
        tier: "reserved-desk" as const,
        monitorOption: "2x27-4k" as const,
      },
    };
    return { offerings, booked };
  };

  test("opens empty without a preselection", async () => {
    const { offerings } = await opening();

    expect(
      openingCoworkDraft({
        kept: Option.none(),
        preselection: Option.none(),
        offerings,
      })
    ).toEqual(defaultCoworkDraft(offerings));
  });

  test("opens on a preselection's tier, day and workstation", async () => {
    const { offerings, booked } = await opening();

    const draft = openingCoworkDraft({
      kept: Option.none(),
      preselection: Option.some(booked),
      offerings,
    });

    expect(draft.tier).toBe("reserved-desk");
    expect(draft.date).toEqual(Option.some(booked.selection.date));
    expect(Option.map(draft.workstation, ({ option }) => option)).toEqual(
      Option.some("2x27-4k")
    );
  });

  test("booking the same choices again later doesn't bring back the date picked before", async () => {
    const { offerings, booked } = await opening();
    const choices = {
      selection: { ...booked.selection, date: undefined },
    };
    const draft = (visit: string) =>
      openingCoworkDraft({
        kept: Option.some({
          seed: bookingPreselectionKey(
            Option.some({ ...choices, visit: "first" })
          ),
          draft: selectCoworkDate(
            defaultCoworkDraft(offerings),
            booked.selection.date
          ),
        }),
        preselection: Option.some({ ...choices, visit }),
        offerings,
      });

    expect(draft("first").date).toEqual(Option.some(booked.selection.date));
    expect(draft("second")).toMatchObject({
      tier: "reserved-desk",
      date: Option.none(),
    });
  });

  test("a new preselection replaces the kept draft; none keeps it", async () => {
    const { offerings, booked } = await opening();
    const earlier = selectCoworkDate(
      defaultCoworkDraft(offerings),
      booked.selection.date
    );
    const kept = Option.some({ seed: "", draft: earlier });

    expect(
      openingCoworkDraft({
        kept,
        preselection: Option.none(),
        offerings,
      })
    ).toBe(earlier);
    expect(
      openingCoworkDraft({
        kept,
        preselection: Option.some(booked),
        offerings,
      }).tier
    ).toBe("reserved-desk");
    expect(
      openingCoworkDraft({
        kept: Option.some({
          seed: bookingPreselectionKey(Option.some(booked)),
          draft: earlier,
        }),
        preselection: Option.some(booked),
        offerings,
      })
    ).toBe(earlier);
  });
});

describe("overnight stay", () => {
  const overnightStay = { startTime: "12:00", endTime: "12:00" };
  const pending = {
    range: Option.none(),
    selection: Option.none(),
    workstationRequirement: Option.none(),
  };
  const stayCatalog = async () => {
    const { registry, draft } = await setup();
    const { offerings: sampled } = await settledValue(
      registry,
      bookingOfferingsAtom("en-US")
    );
    return {
      offerings: withReservedDeskOvernightStay(sampled, undefined),
      withOvernight: withReservedDeskOvernightStay(sampled, overnightStay),
      draft,
    };
  };

  test("offers the switch only for a Reserved Desk whose offering advertises it", async () => {
    const { offerings, withOvernight, draft } = await stayCatalog();
    const reservedDesk = selectCoworkTier(draft, "reserved-desk");
    const switchFor = (shown: CoworkDraft, catalog: typeof offerings) =>
      coworkBookingModel({
        draft: shown,
        now,
        offerings: catalog,
        bookableDates: bookableDatesOf(catalog, shown),
        availability: pending,
      }).overnightStay;

    expect(switchFor(reservedDesk, withOvernight)).toEqual(
      Option.some(overnightStay)
    );
    expect(switchFor(draft, withOvernight)).toEqual(Option.none());
    expect(switchFor(reservedDesk, offerings)).toEqual(Option.none());
  });

  test("a kept overnight stay opens as a day once the catalog stops offering it", async () => {
    const { offerings, withOvernight, draft } = await stayCatalog();
    const overnight = selectCoworkStay(
      selectCoworkTier(draft, "reserved-desk"),
      "overnight"
    );
    const kept = Option.some({ seed: "", draft: overnight });
    const opened = (catalog: typeof offerings) =>
      openingCoworkDraft({
        kept,
        preselection: Option.none(),
        offerings: catalog,
      });

    expect(opened(withOvernight)).toBe(overnight);
    expect(opened(offerings).stay).toBe("day");
  });

  test("the overnight selection carries its stay and times to checkout", async () => {
    const { registry, draft } = await setup();
    const { withOvernight } = await stayCatalog();
    const reservedDesk = selectCoworkTier(draft, "reserved-desk");
    const day = await settledModel(registry, reservedDesk);
    const quote = await settledValue(
      registry,
      bookingQuoteAtom(Option.getOrThrow(day.quotable), "en-US")
    );

    const model = coworkBookingModel({
      draft: selectCoworkStay(reservedDesk, "overnight"),
      now,
      offerings: withOvernight,
      bookableDates: bookableDatesOf(
        withOvernight,
        selectCoworkStay(reservedDesk, "overnight")
      ),
      availability: pending,
    });
    const request = checkoutRequestOf({
      locale: "en-US",
      selection: model.selection,
      blockers: [],
      quote: Option.some(quote),
      overnightStay,
    });

    expect(Option.getOrThrow(day.selection)).not.toHaveProperty("stay");
    expect(
      Option.map(request, ({ selection, overnightStay: times }) => [
        selection.stay,
        times,
      ])
    ).toEqual(Option.some(["overnight", overnightStay]));
  });
});
