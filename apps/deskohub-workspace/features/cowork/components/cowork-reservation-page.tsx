import {
  type CoworkEntryPacks,
  firstEntryPackDate,
  getEntryPackCoworkTier,
  type InitialCoworkEntryPack,
  noCoworkBookingPasses,
} from "@deskohub/workspace-domain/features/cowork/cowork-entry-packs";
import { getCoworkDateAdvertisedPriceRequests } from "@deskohub/workspace-domain/features/reservation/cowork-advertised-price";
import {
  type CoworkReservationInput,
  getCoworkReservationDefaultValues,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { coworkSelectionLink } from "@deskohub/workspace-domain/features/reservation/cowork-selection-link";
import {
  getCoworkPageOfferingPriceRequests,
  getCoworkPageOfferings,
} from "@deskohub/workspace-domain/features/reservation/reservation-page-offerings";
import { Effect, Layer } from "effect";
import { redirect } from "next/navigation";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { getAccountSignInPath } from "@/features/account/routes";
import {
  isWorkspaceCoworkCurrentProductTier,
  workspaceProductMonitorOptions,
} from "@/features/checkout/product-catalog";
import { type Locale, m } from "@/features/i18n";
import { isCoworkPassesPageOpenAfterConnection } from "@/features/passes/backend/cowork-passes-release-gate.server";
import { isTeamTablePageOpenAfterConnection } from "@/features/public-pages/backend/team-table-public-release.server";
import { isOvernightStayOfferedAfterConnection } from "@/features/reservation/backend/overnight-stay-release-gate.server";
import { isRememberedCoworkOfferAvailable } from "@/features/reservation/backend/reservation-existing-customer.server";
import { createReservationPage } from "@/features/reservation/components/create-reservation-page.server";
import { canCoworkTierHaveOvernightStay } from "@/features/reservation/cowork-stay";
import { reservationCheckoutStepQueryParam } from "@/features/reservation/reservation-checkout-step";
import {
  coworkReservationPath,
  getCoworkReservationPath,
} from "@/features/reservation/routes";
import { getCoworkAvailabilityQueries } from "@/features/reservation/workspace-availability";
import { preloadTeamTableSeatCapacities } from "@/features/team-table/backend/team-table-capacity-preload.server";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { Button } from "@/shared/components/ui/button";
import { CardContent } from "@/shared/components/ui/card";
import { PanelCard } from "@/shared/components/ui/panel-card";
import { getSearchParam } from "@/shared/utils";
import { toURLSearchParams } from "@/shared/utils/search-params";
import {
  loadCoworkCustomerPasses,
  unreadCoworkCustomerPasses,
} from "../backend/cowork-customer-passes";
import { isLinkedWorkstationAutoAdded } from "../cowork-workstation-origin-link";
import {
  CoworkReservationForm,
  CoworkReservationFormFallback,
} from "./cowork-reservation-form";
import {
  buildCoworkTeamTableOffer,
  type CoworkTeamTableOffer,
} from "./cowork-team-table-cta";

const withWorkspaceDate = (values: CoworkReservationInput, today: string) =>
  values.date ? values : { ...values, date: today };

type CoworkReservationPageData = {
  readonly entryPackOffered: boolean;
  readonly bookingPasses: CoworkEntryPacks;
  /**
   * Whether the form offers passes to buy: not to a customer holding an
   * active or upcoming Unlimited pass, nor one whose passes couldn't be read.
   */
  readonly passPurchaseOffered: boolean;
  /** Whether a Reserved Desk can be booked as an overnight stay. */
  readonly overnightStayOffered: boolean;
  /** Configured Team Table sizes and minimum base price when enabled. */
  readonly teamTableOffer?: CoworkTeamTableOffer;
};

type CoworkPageSelection = CoworkReservationInput & {
  readonly bookingPasses: CoworkEntryPacks;
  readonly initialEntryPack?: InitialCoworkEntryPack;
  /** Whether the form had added the workstation it opens with. */
  readonly initialWorkstationAutoAdded: boolean;
};

const applyEntryPack = (
  values: CoworkReservationInput,
  bookingPasses: CoworkEntryPacks,
  passId: string | undefined,
  today: string,
  dateWasRequested: boolean
): Omit<CoworkPageSelection, "initialWorkstationAutoAdded"> => {
  if (passId === undefined) return { ...values, bookingPasses };

  const pack = bookingPasses.packs.find(({ id }) => id === passId);
  const date = dateWasRequested
    ? values.date
    : pack && firstEntryPackDate(pack, today, bookingPasses.claimedDates);

  if (!pack || !date) {
    return {
      ...values,
      bookingPasses,
      initialEntryPack: { kind: "invalid-link" },
    };
  }

  const entryTier = getEntryPackCoworkTier(pack.tier);
  return {
    ...values,
    bookingPasses,
    initialEntryPack: { kind: "applied", packId: pack.id },
    date,
    entryTier,
    coffee: entryTier !== "open-space" || values.coffee,
    monitorOption:
      pack.tier === "reserved-desk-workstation"
        ? (values.monitorOption ?? workspaceProductMonitorOptions[0])
        : undefined,
    stay: canCoworkTierHaveOvernightStay(entryTier) ? values.stay : undefined,
  };
};

/** Drops a linked or restored overnight stay the page doesn't offer. */
const withOfferedStay = (
  values: CoworkReservationInput,
  { overnightStayOffered }: CoworkReservationPageData
): CoworkReservationInput =>
  overnightStayOffered ? values : { ...values, stay: undefined };

export const coworkReservationPage = createReservationPage({
  breadcrumbs: (locale) => [
    { pathname: "/coworking", name: m.coworkingBreadcrumb({}, { locale }) },
    {
      pathname: coworkReservationPath,
      name: m.reservationCoworkBreadcrumb({}, { locale }),
    },
  ],
  fallback: (locale) => <CoworkReservationFormFallback locale={locale} />,
  kind: "cowork",
  loadPageData: async (): Promise<CoworkReservationPageData> => {
    const [entryPackOffered, overnightStayOffered, teamTableEnabled] =
      await Promise.all([
        isCoworkPassesPageOpenAfterConnection(),
        isOvernightStayOfferedAfterConnection(),
        isTeamTablePageOpenAfterConnection(),
      ]);
    const teamTableCapacities = teamTableEnabled
      ? await preloadTeamTableSeatCapacities(
          "reservation.cowork.load-team-table-sizes"
        )
      : null;
    const teamTableOffer = teamTableCapacities
      ? buildCoworkTeamTableOffer(teamTableCapacities)
      : undefined;
    return {
      entryPackOffered,
      bookingPasses: noCoworkBookingPasses,
      // The form's page data decides per visitor.
      passPurchaseOffered: false,
      overnightStayOffered,
      teamTableOffer,
    };
  },
  loadFormPageData: async (pageData, request) => {
    if (!pageData.entryPackOffered) return pageData;
    const {
      checkoutAccount,
      locale,
      restoredReservation,
      searchParams,
      verifiedContactReturn,
    } = request;
    if (
      !restoredReservation &&
      getSearchParam(searchParams, "pass") !== undefined
    ) {
      const params = toURLSearchParams(searchParams);
      const bookingPath = getCoworkReservationPath(locale);
      if (checkoutAccount.status === "signed-out") {
        redirect(getAccountSignInPath(locale, `${bookingPath}?${params}`));
      }
      if (
        verifiedContactReturn &&
        params.get(reservationCheckoutStepQueryParam) === "contact"
      ) {
        params.delete(reservationCheckoutStepQueryParam);
        redirect(`${bookingPath}?${params}`);
      }
    }
    const customerPasses = await loadCoworkCustomerPasses(
      restoredReservation?.entryPack
    ).pipe(
      Effect.provide(
        Layer.mergeAll(WorkspaceDatabase.Default, CurrentCustomerAccount.Live)
      ),
      runWorkspaceEffectOrElse("cowork.load-booking-passes", {
        boundary: "page",
        failureCode: "cowork.booking-passes-unavailable",
        orElse: () => unreadCoworkCustomerPasses,
      })
    );
    return { ...pageData, ...customerPasses };
  },
  pathname: coworkReservationPath,
  prefillsContact: true,
  // A historical tier can't be booked again, so its customer starts over.
  restore: (
    reservation,
    searchParams,
    { entryPack, locale, pageData, today }
  ) => {
    if (!isWorkspaceCoworkCurrentProductTier(reservation.entryTier)) {
      return {
        kind: "replaced",
        content: <CoworkOfferReplaced locale={locale} />,
      };
    }

    const { bookingPasses } = pageData;
    const signedValues = getCoworkReservationDefaultValues(reservation);
    const values = withOfferedStay(
      withWorkspaceDate(
        coworkSelectionLink.restore(signedValues, searchParams, { locale }),
        today
      ),
      pageData
    );
    const restoredPack =
      entryPack &&
      bookingPasses.packs.find(({ id }) => id === entryPack.passId);
    const keepsPackTier =
      !restoredPack ||
      (values.entryTier === getEntryPackCoworkTier(restoredPack.tier) &&
        (restoredPack.tier !== "reserved-desk-workstation" ||
          values.monitorOption));
    const restoredValues = keepsPackTier
      ? values
      : withOfferedStay(signedValues, pageData);
    const initialValues: CoworkPageSelection = {
      ...restoredValues,
      initialWorkstationAutoAdded: isLinkedWorkstationAutoAdded(
        searchParams,
        restoredValues
      ),
      date: values.date,
      bookingPasses,
      initialEntryPack: restoredPack
        ? { kind: "applied", packId: restoredPack.id }
        : entryPack && { kind: "unavailable" },
    };
    return {
      kind: "restored",
      values: initialValues,
    };
  },
  /**
   * Cowork form values from a link, filled from the customer's last cowork
   * offer only while that offer is still bookable on the form's date.
   */
  read: Effect.fn("coworkReservationPage.read")(function* (
    searchParams,
    { lastReservation, locale, pageData, today }
  ) {
    const queryValues = withOfferedStay(
      withWorkspaceDate(
        coworkSelectionLink.read(searchParams, { locale }),
        today
      ),
      pageData
    );
    const { bookingPasses } = pageData;
    const toPageSelection = (
      values: Omit<CoworkPageSelection, "initialWorkstationAutoAdded">
    ): CoworkPageSelection => ({
      ...values,
      initialWorkstationAutoAdded: isLinkedWorkstationAutoAdded(
        searchParams,
        values
      ),
    });
    const requestedPack = pageData.entryPackOffered
      ? getSearchParam(searchParams, "pass")
      : undefined;
    if (requestedPack !== undefined || !lastReservation) {
      return toPageSelection(
        applyEntryPack(
          queryValues,
          bookingPasses,
          requestedPack,
          today,
          getSearchParam(searchParams, "date") === queryValues.date
        )
      );
    }

    const rememberedValues = withOfferedStay(
      withWorkspaceDate(
        coworkSelectionLink.read(searchParams, { locale, lastReservation }),
        today
      ),
      pageData
    );
    if (
      rememberedValues.entryTier === queryValues.entryTier &&
      rememberedValues.coffee === queryValues.coffee &&
      rememberedValues.monitorOption === queryValues.monitorOption
    ) {
      return toPageSelection({ ...queryValues, bookingPasses });
    }

    const values = (yield* isRememberedCoworkOfferAvailable(rememberedValues))
      ? rememberedValues
      : queryValues;
    return toPageSelection({ ...values, bookingPasses });
  }),
  // Every price and the initial availability render with the content, so no
  // option streams in later and resizes the form.
  preload: (values, { locale, submittedCode, today }) => ({
    advertisedPrices: getCoworkDateAdvertisedPriceRequests({
      date: values.date,
      locale,
      submittedCode,
    }),
    availability: Object.values(
      getCoworkAvailabilityQueries({ ...values, today })
    ),
  }),
  offeringPrices: (values, { locale }) =>
    getCoworkPageOfferingPriceRequests({
      coffee: Boolean(values.coffee),
      date: values.date,
      locale,
    }),
  offerings: (values, advertisedPrices, { locale }) =>
    getCoworkPageOfferings({
      advertisedPrices,
      coffee: Boolean(values.coffee),
      date: values.date,
      locale,
    }),
  renderForm: ({
    initialValues: {
      bookingPasses,
      initialEntryPack,
      initialWorkstationAutoAdded,
      ...initialValues
    },
    ...form
  }) => (
    <CoworkReservationForm
      bookingPasses={bookingPasses}
      checkoutCustomer={form.checkoutCustomer}
      checkoutSessionId={form.checkoutSessionId}
      entryPackOffered={form.pageData.entryPackOffered}
      initialAdvertisedPrices={form.initialAdvertisedPrices}
      initialAvailability={form.initialAvailability}
      initialEntryPack={initialEntryPack}
      initialValues={initialValues}
      initialWorkstationAutoAdded={initialWorkstationAutoAdded}
      locale={form.locale}
      overnightStayOffered={form.pageData.overnightStayOffered}
      passPurchaseOffered={form.pageData.passPurchaseOffered}
      replacementToken={form.replacementToken}
      submittedCode={form.submittedCode}
      teamTableOffer={form.pageData.teamTableOffer}
      today={form.today}
    />
  ),
});

export function CoworkOfferReplaced({ locale }: { readonly locale: Locale }) {
  return (
    <PanelCard padding="none" size="hero">
      <div className="space-y-3 p-6">
        <h2 className="text-3xl text-navy-blue sm:text-hero-title">
          {m.reservationValidationCoworkOfferReplaced({}, { locale })}
        </h2>
      </div>
      <CardContent>
        <Button asChild size="xl" caps fullWidth>
          <a href={getCoworkReservationPath(locale)}>
            {m.checkoutPayRestartButton({}, { locale })}
          </a>
        </Button>
      </CardContent>
    </PanelCard>
  );
}
