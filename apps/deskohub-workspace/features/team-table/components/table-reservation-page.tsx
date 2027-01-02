import { defaultReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { tableSelectionLink } from "@deskohub/workspace-domain/features/reservation/table-selection-link";
import { Effect } from "effect";
import { TeamTableOffersStructuredData } from "@/features/pricing/components/team-table-offers-structured-data";
import {
  getTeamTableOfferPriceRequests,
  getTeamTableOfferPrices,
} from "@/features/pricing/team-table-offer-prices";
import {
  createReservationPage,
  type ReservationPageRestoration,
} from "@/features/reservation/components/create-reservation-page.server";
import { hasReservationIntervalEnded } from "@/features/reservation/reservation-interval";
import { tableReservationPath } from "@/features/reservation/routes";
import { getTableAvailabilityQuery } from "@/features/reservation/workspace-availability";
import { preloadTeamTableSeatCapacities } from "../backend/team-table-capacity-preload.server";
import {
  createDefaultTableBookingPeople,
  getTableBookingPriceRequest,
  restoreTableBookingPeople,
  type TableBookingFormInput,
} from "../table-booking-form-values";
import { getTableBookingSelection } from "../table-booking-selection";
import {
  TableReservationForm,
  TableReservationFormFallback,
  TableReservationFormUnavailable,
} from "./table-reservation-form";

type TableReservationPageValues = TableBookingFormInput & {
  readonly priorDateUnavailable?: boolean;
};

export const tableReservationPage = createReservationPage({
  kind: "table",
  pathname: tableReservationPath,
  fallback: (locale) => <TableReservationFormFallback locale={locale} />,
  loadPageData: () =>
    preloadTeamTableSeatCapacities("reservation.table.load-sizes"),
  prefillsContact: false,
  read: (searchParams, { pageData, today }) => {
    const selection = getTableBookingSelection(
      tableSelectionLink.read(searchParams),
      {
        capacities: pageData ?? [],
        today,
      }
    );
    return Effect.succeed({
      ...selection,
      name: "",
      email: "",
      phone: "",
      billing: defaultReservationBillingSelection,
      marketingConsent: false,
      people: createDefaultTableBookingPeople(selection.seats),
    } satisfies TableBookingFormInput);
  },
  restore: (
    reservation,
    searchParams,
    { pageData, today }
  ): ReservationPageRestoration<TableReservationPageValues> => {
    if (hasReservationIntervalEnded(reservation)) return { kind: "ended" };
    const booked = tableSelectionLink.fromStored({
      reservedFrom: Temporal.Instant.from(reservation.startsAt),
      reservedUntil: Temporal.Instant.from(reservation.endsAt),
      seats: reservation.seats,
    });
    if (!booked) return { kind: "ended" };
    const restored = tableSelectionLink.restore(booked, searchParams);
    const capacities = pageData ?? [];
    const restoredSize = restored.seats ?? reservation.seats;
    const selection = getTableBookingSelection(restored, { capacities, today });
    return {
      kind: "restored",
      values: {
        ...selection,
        ...(selection.seats !== restoredSize && {
          seats: 0,
          startTime: "",
          endTime: "",
        }),
        priorDateUnavailable:
          restored.date !== undefined && restored.date < today,
        name: reservation.name,
        email: reservation.email,
        phone: reservation.phone,
        billing: reservation.billing,
        marketingConsent: false,
        people: createDefaultTableBookingPeople(selection.seats),
      },
    };
  },
  preload: (values, { locale, submittedCode, today }) => {
    const request = getTableBookingPriceRequest(values, {
      locale,
      submittedCode,
    });
    return {
      advertisedPrices: request ? [request] : [],
      availability: values.seats
        ? [getTableAvailabilityQuery({ today, seats: values.seats })]
        : [],
    };
  },
  offeringPrices: (_values, { locale, pageData, today }) =>
    getTeamTableOfferPriceRequests(pageData ?? [], { date: today, locale }),
  // The Team Table's offers are one per size, which only this page's own
  // structured data lists.
  offerings: () => [],
  renderForm: ({ checkoutPeopleSelection, pageData, ...form }) =>
    pageData?.length ? (
      <>
        <TeamTableOffersStructuredData
          locale={form.locale}
          prices={getTeamTableOfferPrices(
            pageData,
            form.initialAdvertisedPrices,
            { date: form.today, locale: form.locale }
          )}
        />
        <TableReservationForm
          {...form}
          capacities={pageData}
          priorDateUnavailable={form.initialValues.priorDateUnavailable}
          initialValues={{
            ...form.initialValues,
            people:
              checkoutPeopleSelection?.kind === "people"
                ? restoreTableBookingPeople(
                    checkoutPeopleSelection.people,
                    form.initialValues.seats
                  )
                : form.initialValues.people,
          }}
        />
      </>
    ) : (
      <TableReservationFormUnavailable
        inventoryUnavailable={pageData === null}
        locale={form.locale}
      />
    ),
});
