import {
  getOfficeOfferAdvertisedPriceRequest,
  getOfficeSeatAdvertisedPriceRequests,
} from "@deskohub/workspace-domain/features/reservation/office-advertised-price";
import {
  getOfficeReservationDayCount,
  getOfficeReservationDefaultValues,
  getOfficeReservationEndsOn,
  type OfficeReservationInput,
} from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { officeSelectionLink } from "@deskohub/workspace-domain/features/reservation/office-selection-link";
import { matchesHeldPeopleSelection } from "@deskohub/workspace-domain/features/reservation/reservation-checkout-contact";
import { getOfficePageOfferings } from "@deskohub/workspace-domain/features/reservation/reservation-page-offerings";
import { Effect, Schema } from "effect";
import {
  getOfficeEditPriceSummary,
  type HeldOfficePrice,
} from "@/features/checkout/checkout-summary-office";
import { loadOfficeReservationSeatCapacity } from "@/features/office/backend/office-reservation-capacity.server";
import { createReservationPage } from "@/features/reservation/components/create-reservation-page.server";
import { officeReservationPath } from "@/features/reservation/routes";
import { getOfficeAvailabilityQuery } from "@/features/reservation/workspace-availability";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  OfficeReservationForm,
  OfficeReservationFormFallback,
} from "./office-reservation-form";

const decodePlainDate = Schema.decodeUnknownSync(plainDateStringSchema);

/** The office selection's start and end as plain dates. */
const getOfficeSelectionDates = (values: OfficeReservationInput) => ({
  startsOn: decodePlainDate(values.startsOn),
  endsOn: decodePlainDate(getOfficeReservationEndsOn(values)),
});

export const officeReservationPage = createReservationPage({
  fallback: (locale) => <OfficeReservationFormFallback locale={locale} />,
  kind: "office",
  pathname: officeReservationPath,
  /** The office seat capacity, loaded alongside the existing customer. */
  loadPageData: loadOfficeReservationSeatCapacity,
  // Office links never prefill a contact, so only an explicit `customer`
  // parameter chooses the mode.
  prefillsContact: false,
  // A selection the URL names after a Pay return replaces the signed one.
  restore: (reservation, searchParams, { pageData: seatCapacity, today }) => ({
    kind: "restored",
    values: officeSelectionLink.restore(
      getOfficeReservationDefaultValues(reservation),
      searchParams,
      { seatCapacity, today }
    ),
  }),
  read: (searchParams, { lastReservation, pageData: seatCapacity, today }) =>
    Effect.succeed(
      officeSelectionLink.read(searchParams, {
        lastReservation,
        seatCapacity,
        today,
      })
    ),
  // Verified attendees sent back by the email check keep the price only while
  // they and the dates still name the held booking.
  holdPrice: (
    { payState: { quote, reservation }, selection },
    { contactEmail, draft, values }
  ): HeldOfficePrice | undefined => {
    const { startsOn, endsOn, seats } = reservation;
    const namesHeldBooking =
      !draft ||
      (values.startsOn === startsOn &&
        values.dayCount === getOfficeReservationDayCount(reservation) &&
        matchesHeldPeopleSelection(selection, draft, { seats, contactEmail }));
    return namesHeldBooking
      ? { startsOn, endsOn, seats, summary: getOfficeEditPriceSummary(quote) }
      : undefined;
  },
  preload: (
    values,
    { locale, pageData: seatCapacity, submittedCode, today }
  ) => ({
    advertisedPrices: getOfficeSeatAdvertisedPriceRequests({
      locale,
      seatCapacity,
      ...getOfficeSelectionDates(values),
      submittedCode,
    }),
    availability: [getOfficeAvailabilityQuery(today)],
  }),
  offeringPrices: (_values, { locale, today }) => [
    getOfficeOfferAdvertisedPriceRequest({ date: today, locale }),
  ],
  offerings: (
    _values,
    advertisedPrices,
    { locale, pageData: seatCapacity, today }
  ) =>
    getOfficePageOfferings({
      advertisedPrices,
      date: today,
      locale,
      seatCapacity,
    }),
  renderForm: (form) => (
    <OfficeReservationForm
      checkoutCustomer={form.checkoutCustomer}
      checkoutPeopleSelection={form.checkoutPeopleSelection}
      checkoutSessionId={form.checkoutSessionId}
      heldOfficePrice={form.heldPrice}
      initialAdvertisedPrices={form.initialAdvertisedPrices}
      initialAvailability={form.initialAvailability}
      initialValues={form.initialValues}
      locale={form.locale}
      replacementToken={form.replacementToken}
      seatCapacity={form.pageData}
      submittedCode={form.submittedCode}
      today={form.today}
    />
  ),
});
