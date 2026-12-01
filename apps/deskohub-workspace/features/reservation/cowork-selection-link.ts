import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { decodeStandardSchema } from "@deskohub/standard-schema";
import { Schema } from "effect";
import {
  getWorkspaceProductByTier,
  isWorkspaceCoworkCurrentProductTier,
  workspaceCoworkCurrentTiers,
  workspaceProductMonitorOptions,
} from "@/features/checkout/product-catalog";
import { defaultPhoneRegion } from "@/features/i18n/phone-region";
import {
  type CoworkReservationInput,
  coworkReservationDefaultValues,
} from "@/features/reservation/cowork-reservation";
import type { StoredCoworkReservationDetails } from "@/features/reservation/cowork-reservation-product";
import {
  canCoworkTierHaveOvernightStay,
  coworkStaySchema,
  getBookedCoworkStay,
  isOvernightCoworkStay,
} from "@/features/reservation/cowork-stay";
import {
  decodeReservationCheckoutCustomer,
  getTrimmedSearchParam,
} from "@/features/reservation/reservation-checkout-query";
import {
  getWorkspaceDate,
  isTodayOrFutureWorkspaceDate,
} from "@/features/reservation/reservation-date";
import type { CustomerLastReservationForKind } from "@/features/reservation/reservation-existing-customer";
import { defineSelectionLink } from "@/features/reservation/selection-link";
import type { SupportedSearchParams } from "@/shared/utils";

const queryBooleanSchema = Schema.toStandardSchemaV1(
  Schema.Literals(["true", "false"] as const)
);
const queryDateSchema = Schema.toStandardSchemaV1(
  Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
    Schema.makeFilter(isTodayOrFutureWorkspaceDate)
  )
);
const queryStaySchema = Schema.toStandardSchemaV1(coworkStaySchema);
const queryTierSchema = Schema.toStandardSchemaV1(
  Schema.Literals(workspaceCoworkCurrentTiers)
);
// `none` turns the workstation off, which an absent parameter can't say: the
// parser fills a missing option from the customer's last reservation.
const noMonitorQueryValue = "none";
const queryMonitorOptionSchema = Schema.toStandardSchemaV1(
  Schema.Literals([...workspaceProductMonitorOptions, noMonitorQueryValue])
);

/**
 * A cowork link names its add-ons together, or leaves both open for the
 * customer's last reservation of the tier to fill.
 */
type CoworkSelection = Pick<CoworkReservationInput, "entryTier"> &
  Partial<Pick<CoworkReservationInput, "date" | "stay">> &
  (
    | Pick<CoworkReservationInput, "coffee" | "monitorOption">
    | { readonly coffee?: undefined; readonly monitorOption?: undefined }
  );

const decodeCoworkQuery = (
  searchParams: SupportedSearchParams,
  locale: Locale
): Partial<CoworkReservationInput> => {
  const requestedTier =
    getTrimmedSearchParam(searchParams, "entryTier") ??
    getTrimmedSearchParam(searchParams, "tier");

  const entryTier = decodeStandardSchema(queryTierSchema, requestedTier);

  const date = decodeStandardSchema(
    queryDateSchema,
    getTrimmedSearchParam(searchParams, "date")
  );

  const coffee = decodeStandardSchema(
    queryBooleanSchema,
    getTrimmedSearchParam(searchParams, "coffee")
  );

  const monitorOption = decodeStandardSchema(
    queryMonitorOptionSchema,
    getTrimmedSearchParam(searchParams, "monitorOption")
  );

  const stay = decodeStandardSchema(
    queryStaySchema,
    getTrimmedSearchParam(searchParams, "stay")
  );

  return {
    ...(entryTier !== undefined && { entryTier }),
    ...(date !== undefined && { date }),
    ...(coffee !== undefined && { coffee: coffee === "true" }),
    ...(monitorOption !== undefined && {
      monitorOption:
        monitorOption === noMonitorQueryValue ? undefined : monitorOption,
    }),
    ...(stay !== undefined && { stay }),
    ...decodeReservationCheckoutCustomer(
      searchParams,
      defaultPhoneRegion(locale)
    ),
  };
};

/**
 * The cowork reservation page's link. A historical tier can't be booked
 * again, so a stored reservation of one gives no link.
 */
export const coworkSelectionLink = defineSelectionLink({
  kind: "cowork",
  params: ["entryTier", "date", "coffee", "monitorOption", "stay"],
  // Older links named the tier `tier`.
  legacyParams: ["tier"],
  /**
   * The customer's last cowork reservation fills the offer options the link
   * leaves open; a link naming another tier replaces the whole remembered
   * offer. A linked phone is read in the page `locale`'s default region.
   */
  read: (
    searchParams: SupportedSearchParams,
    {
      locale,
      lastReservation,
    }: {
      readonly locale: Locale;
      readonly lastReservation?: CustomerLastReservationForKind<"cowork">;
    }
  ): CoworkReservationInput => {
    const query = decodeCoworkQuery(searchParams, locale);
    const values: CoworkReservationInput = {
      ...coworkReservationDefaultValues,
      ...(lastReservation &&
        (query.entryTier === undefined ||
          query.entryTier === lastReservation.entryTier) && {
          entryTier: lastReservation.entryTier,
          coffee: lastReservation.coffee,
          monitorOption: lastReservation.monitorOption,
        }),
      ...query,
      marketingConsent: false,
    };

    const product = getWorkspaceProductByTier(values.entryTier);

    return {
      ...values,
      ...(product.coffeeAddon === "included" && { coffee: true }),
      ...(product.workstationAddon === "unavailable" && {
        monitorOption: undefined,
      }),
      // Only Open Space and Reserved Desk offer an overnight stay.
      ...(!canCoworkTierHaveOvernightStay(values.entryTier) && {
        stay: undefined,
      }),
    };
  },
  write: (selection: CoworkSelection) => ({
    entryTier: selection.entryTier,
    date: selection.date || undefined,
    ...(selection.coffee === undefined
      ? { coffee: undefined, monitorOption: undefined }
      : {
          coffee: String(selection.coffee),
          monitorOption:
            selection.monitorOption ??
            (getWorkspaceProductByTier(selection.entryTier).workstationAddon ===
            "optional"
              ? noMonitorQueryValue
              : undefined),
        }),
    stay: isOvernightCoworkStay(selection.entryTier, selection.stay)
      ? "overnight"
      : undefined,
  }),
  /**
   * The stored offer and arrival date, with its add-ons and, for an overnight
   * stay, the stay its booked interval shows.
   */
  fromStored: (
    reservation: StoredCoworkReservationDetails & {
      readonly reservedFrom: Temporal.Instant;
      readonly reservedUntil: Temporal.Instant;
    }
  ): CoworkSelection | undefined =>
    isWorkspaceCoworkCurrentProductTier(reservation.entryTier)
      ? {
          entryTier: reservation.entryTier,
          date: getWorkspaceDate(reservation.reservedFrom).toString(),
          coffee: reservation.coffee,
          monitorOption: reservation.monitorOption,
          ...(getBookedCoworkStay({
            tier: reservation.entryTier,
            interval: {
              startsAt: reservation.reservedFrom,
              endsAt: reservation.reservedUntil,
            },
          }) === "overnight" && { stay: "overnight" }),
        }
      : undefined,
});
