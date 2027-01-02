"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import type { PreloadedAdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import {
  findOfficeSeatAdvertisedPriceRequest,
  getOfficeSeatAdvertisedPriceRequests,
  officeSeatOptions,
} from "@deskohub/workspace-domain/features/reservation/office-advertised-price";
import { getOfficeReservationIntervalInput } from "@deskohub/workspace-domain/features/reservation/office-reservation";
import {
  getOfficeReservationDayCount,
  getOfficeReservationEndsOn,
  getOfficeReservationOrder,
  type OfficeReservationData,
  type OfficeReservationInput,
  officeReservationDetailsSchema,
  officeReservationSchema,
} from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { officeSelectionLink } from "@deskohub/workspace-domain/features/reservation/office-selection-link";
import type { CheckoutPeopleSelection } from "@deskohub/workspace-domain/features/reservation/reservation-checkout-contact";
import type { ReservationCheckoutCustomerForm } from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import { Option, Result, Schema } from "effect";
import { useId, useMemo, useState } from "react";
import {
  type FieldName,
  type Resolver,
  useForm,
  useWatch,
} from "react-hook-form";
import type { CheckoutSessionId } from "@/features/checkout/checkout-identifiers";
import type { HeldOfficePrice } from "@/features/checkout/checkout-summary-office";
import { getWorkspaceOfficeProductTitle } from "@/features/checkout/product-catalog.i18n";
import { getOfficeSeatsAmount } from "@/features/checkout/reservation-quote-office";
import type { CanonicalPromotionCode } from "@/features/discounts";
import { defaultPhoneRegion, type Locale, m } from "@/features/i18n";
import { ReservationAdvertisedPrice } from "@/features/reservation/components/reservation-advertised-price";
import {
  ReservationCheckoutForm,
  type ReservationSpace,
} from "@/features/reservation/components/reservation-checkout-form";
import type { ReservationEmailConfirmationValues } from "@/features/reservation/components/reservation-customer-fields";
import { ReservationFormDateInput } from "@/features/reservation/components/reservation-date-input";
import {
  ReservationCustomerFieldsFallback,
  ReservationFormFallback,
  ReservationSkeletonBlock,
  ReservationSkeletonField,
  ReservationSubmitFallback,
} from "@/features/reservation/components/reservation-form-fallback";
import { ReservationFormLabel } from "@/features/reservation/components/reservation-form-label";
import { useAdvertisedOptionPrices } from "@/features/reservation/components/use-advertised-option-prices";
import { useWatchedSelection } from "@/features/reservation/components/use-reservation-selection-url";
import type { PreloadedWorkspaceAvailability } from "@/features/reservation/workspace-availability";
import { initialReservationPeople } from "@/features/reservation-invitees/components/reservation-people-editing";
import { ReservationPeopleField } from "@/features/reservation-invitees/components/reservation-people-field";
import {
  getReservationPeopleSeats,
  type ReservationPeople,
  type ReservationPeopleIssue,
  reservationPeopleSchema,
  validateReservationPeople,
} from "@/features/reservation-invitees/reservation-people";
import { Button } from "@/shared/components/ui/button";
import {
  FormControl,
  FormField,
  FormItem,
  FormMessage,
} from "@/shared/components/ui/form";
import { formatMoney } from "@/shared/money/money";
import { OfficeDayCountInput } from "./office-day-count-input";
import { getOfficeReservationSelectionSummary } from "./office-reservation-selection-summary";
import { useOfficeAvailability } from "./use-office-availability";
import { useOfficeDayCountBounds } from "./use-office-day-count-bounds";

type OfficeReservationFormProps = {
  readonly checkoutSessionId?: CheckoutSessionId;
  readonly heldOfficePrice?: HeldOfficePrice;
  readonly checkoutCustomer: ReservationCheckoutCustomerForm;
  readonly checkoutPeopleSelection?: CheckoutPeopleSelection;
  readonly seatCapacity: number;
  readonly initialAdvertisedPrices?: ReadonlyArray<PreloadedAdvertisedPrice>;
  readonly initialAvailability?: ReadonlyArray<PreloadedWorkspaceAvailability>;
  readonly initialValues: OfficeReservationInput & {
    readonly people?: ReservationPeople;
  };
  readonly locale: Locale;
  readonly replacementToken?: string;
  readonly submittedCode?: CanonicalPromotionCode;
  readonly today: string;
};

/**
 * The office form's values: the selection and contact, and who is coming.
 * The people list stays in form state between the steps and goes to the
 * server with the submitted reservation, never into the selection link.
 */
type OfficeReservationFormValues = OfficeReservationInput &
  ReservationEmailConfirmationValues & {
    /** A seat-only selection applied by WebMCP has no guest list. */
    readonly people: ReservationPeople | null;
  };

type OfficeCheckoutFormData = OfficeReservationData & {
  readonly people?: ReservationPeople;
};

const hasResolvedOfficeReservation = (
  values: OfficeReservationData | Record<string, never>
): values is OfficeReservationData => "seats" in values;

/** A people list the server would refuse, as the booking form words it. */
const getReservationPeopleIssueError = (
  issue: ReservationPeopleIssue,
  locale: Locale
) => {
  if (issue._tag === "NoPeople") {
    return {
      type: issue._tag,
      message: m.officePeopleNoPeople({}, { locale }),
    };
  }
  if (issue._tag === "OverCapacity") {
    return {
      type: issue._tag,
      message: m.officePeopleOverCapacity(
        { maximum: issue.seatCapacity },
        { locale }
      ),
    };
  }
  return {
    type: reservationInviteeRejectedErrorType[issue.reason],
    message: {
      invalid: m.officePeopleInvalidEmail({}, { locale }),
      duplicate: m.officePeopleDuplicateEmail({}, { locale }),
      contact: m.officePeopleContactEmail({}, { locale }),
    }[issue.reason],
  };
};

const reservationInviteeRejectedErrorType = {
  invalid: "invitee-invalid",
  duplicate: "invitee-duplicate",
  // The list marks the invitee row that repeats the contact's email.
  contact: "invitee-contact",
} as const;

/**
 * Adds the people check to the form's schema resolver: every invitee, then
 * that someone is coming and fits, against the contact email once known, so
 * an invitee who turns out to be the contact sends the booker back to the list.
 */
const withReservationPeopleCheck =
  (
    resolver: Resolver<OfficeReservationInput, unknown, OfficeReservationData>,
    { locale, seatCapacity }: { locale: Locale; seatCapacity: number }
  ): Resolver<OfficeReservationFormValues, unknown, OfficeCheckoutFormData> =>
  async (values, context, options) => {
    // The schema checks every field but the people list, which it does not know.
    const result = await resolver(values, context, {
      ...options,
      names: options.names?.filter(
        (name): name is FieldName<OfficeReservationInput> => name !== "people"
      ),
    });
    if (values.people === null) {
      return values.seats <= seatCapacity
        ? result
        : {
            values: {},
            errors: {
              ...result.errors,
              people: getReservationPeopleIssueError(
                { _tag: "OverCapacity", seatCapacity },
                locale
              ),
            },
          };
    }

    const checked = validateReservationPeople(values.people, {
      seatCapacity,
      contactEmail: values.email.trim() || undefined,
    });
    if (Result.isSuccess(checked)) {
      return hasResolvedOfficeReservation(result.values)
        ? { values: { ...result.values, people: checked.success }, errors: {} }
        : result;
    }
    return {
      values: {},
      errors: {
        ...result.errors,
        people: getReservationPeopleIssueError(checked.failure, locale),
      },
    };
  };

const decodeSelection = Schema.decodeUnknownOption(
  officeReservationDetailsSchema
);

const reservationPeopleEqual = Schema.toEquivalence(reservationPeopleSchema);

const getSelection = (
  startsOn: string | undefined,
  dayCount: number | undefined,
  seats: number | undefined
) => {
  if (!(startsOn && dayCount)) return undefined;

  return Option.getOrUndefined(
    decodeSelection({
      kind: "office",
      startsOn,
      endsOn: getOfficeReservationEndsOn({ startsOn, dayCount }),
      seats,
    })
  );
};

export function OfficeReservationForm({
  checkoutSessionId,
  checkoutCustomer,
  checkoutPeopleSelection,
  heldOfficePrice,
  seatCapacity,
  initialAdvertisedPrices = [],
  initialAvailability,
  initialValues,
  locale,
  replacementToken: initialReplacementToken,
  submittedCode,
  today,
}: OfficeReservationFormProps) {
  const [replacementToken, setReplacementToken] = useState(
    initialReplacementToken
  );
  const initialPeople =
    checkoutPeopleSelection?.kind === "seats"
      ? null
      : (checkoutPeopleSelection?.people ??
        initialValues.people ??
        initialReservationPeople);
  const form = useForm<
    OfficeReservationFormValues,
    unknown,
    OfficeCheckoutFormData
  >({
    resolver: withReservationPeopleCheck(
      effectSchemaResolver(officeReservationSchema(defaultPhoneRegion(locale))),
      { locale, seatCapacity }
    ),
    defaultValues: {
      ...initialValues,
      people: initialPeople,
      seats:
        checkoutPeopleSelection?.kind === "seats"
          ? checkoutPeopleSelection.seats
          : getReservationPeopleSeats(
              initialPeople ?? initialReservationPeople
            ),
    },
    mode: "onBlur",
    reValidateMode: "onChange",
  });
  const peopleLabelId = useId();
  const [contactName, contactEmail] = useWatch({
    control: form.control,
    name: ["name", "email"],
  });
  const people = useWatch({ control: form.control, name: "people" });
  const watchedSelection = useWatchedSelection(
    officeSelectionLink,
    form.control
  );
  const { startsOn, dayCount, seats } = watchedSelection;
  const selection = useMemo(
    () => getSelection(startsOn, dayCount, seats),
    [dayCount, seats, startsOn]
  );
  const { availabilityResult, maximumEndsOn } = useOfficeAvailability({
    initialAvailability,
    replacementToken,
    today,
  });
  const advertisedPriceRequests = useMemo(
    () =>
      selection
        ? getOfficeSeatAdvertisedPriceRequests({
            seatCapacity,
            locale,
            startsOn: selection.startsOn,
            endsOn: selection.endsOn,
            submittedCode,
          })
        : [],
    [seatCapacity, locale, selection, submittedCode]
  );
  const advertisedPrices = useAdvertisedOptionPrices({
    family: officeSeatOptions,
    initialAdvertisedPrices,
    productLabel: getWorkspaceOfficeProductTitle(locale),
    requests: advertisedPriceRequests,
    selected: findOfficeSeatAdvertisedPriceRequest(
      advertisedPriceRequests,
      seats
    ),
  });
  const samePeople =
    people === initialPeople ||
    (people != null &&
      initialPeople != null &&
      reservationPeopleEqual(people, initialPeople));
  const heldSummary =
    heldOfficePrice &&
    selection?.startsOn === heldOfficePrice.startsOn &&
    selection.endsOn === heldOfficePrice.endsOn &&
    selection.seats === heldOfficePrice.seats &&
    samePeople
      ? heldOfficePrice.summary
      : undefined;
  const heldItem = heldSummary?.sections[0]?.items[0];
  const heldOfficeProduct =
    heldItem && "seatAmount" in heldItem ? heldItem : undefined;
  const heldPrice: ReservationSpace<OfficeCheckoutFormData>["price"] =
    heldSummary && heldOfficeProduct
      ? {
          total: {
            amount: heldSummary.total,
            ...("originalAmount" in heldOfficeProduct && {
              originalAmount: heldOfficeProduct.originalAmount,
            }),
          },
          sale: heldOfficeProduct.discounts
            ? {
                discounts: heldOfficeProduct.discounts,
                productLabel: getWorkspaceOfficeProductTitle(locale),
              }
            : undefined,
        }
      : undefined;
  const officeQuoteItem =
    heldOfficeProduct ?? advertisedPrices.selectedPrice?.quote.items[0];
  const displayedTotal = heldPrice?.total ?? advertisedPrices.checkout.total;
  const { availability, maximumDayCount, unavailableDates } =
    useOfficeDayCountBounds({
      availabilityResult,
      form,
      locale,
      maximumEndsOn,
      selection: watchedSelection,
    });
  const basePriceLabel = selection
    ? m.reservationOfficeBasePriceLabel(
        { dayCount: getOfficeReservationDayCount(selection) },
        { locale }
      )
    : getWorkspaceOfficeProductTitle(locale);

  return (
    <ReservationCheckoutForm<
      OfficeReservationFormValues,
      OfficeCheckoutFormData
    >
      checkoutCustomer={checkoutCustomer}
      advertisedPrice={advertisedPrices.checkout}
      availability={{
        ...availability,
        requested: selection && {
          kind: "office",
          ...getOfficeReservationIntervalInput(selection),
        },
      }}
      checkoutSessionId={checkoutSessionId}
      fields={{
        selection: [...officeSelectionLink.params, "people"],
        emailConfirmation: "emailConfirmation",
        marketingConsent: { name: "marketingConsent", value: true },
      }}
      form={form}
      getReservation={getOfficeReservationOrder}
      locale={locale}
      onHoldPrepared={setReplacementToken}
      selectionSummary={getOfficeReservationSelectionSummary(
        { startsOn, dayCount, seats },
        locale
      )}
      selection={{
        kind: officeSelectionLink.kind,
        // Only the site tool applies this selection. Ordinary links start
        // with You, while the tool books its quoted number of unnamed seats.
        fromSearchParams: (searchParams, visit) => {
          for (const { name, value } of officeSelectionLink.readFieldValues(
            searchParams,
            { seatCapacity, today }
          )) {
            if (name === "seats")
              visit(name, Number(searchParams.get("seats")));
            else visit(name, value);
          }
          visit("people", null);
        },
      }}
      space={{
        price: heldPrice,
        checkoutExtras: ({ people }) => ({
          ...(people && { people }),
          // The server reviews the current price against the one shown here.
          ...(heldPrice && { displayedOfficePrice: heldSummary }),
        }),
        contactExtras: ({ people, seats }) => ({
          officeSelection: people
            ? { kind: "people", people }
            : { kind: "seats", seats },
        }),
        siteTool: { officeSelection: selection },
      }}
    >
      <fieldset className="flex flex-col gap-y-2">
        <legend className="text-sm font-semibold uppercase tracking-[0.14em] text-navy-blue/72 after:content-['_*']">
          {m.reservationOfficeDateRangeLabel({}, { locale })}
        </legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <FormField
            control={form.control}
            name="startsOn"
            render={({ field }) => (
              <FormItem>
                <ReservationFormLabel required>
                  {m.reservationOfficeStartDateLabel({}, { locale })}
                </ReservationFormLabel>
                <ReservationFormDateInput
                  {...field}
                  label={m.reservationOfficeStartDateLabel({}, { locale })}
                  locale={locale}
                  maximum={maximumEndsOn}
                  minimum={today}
                  unavailableDates={unavailableDates}
                />
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="dayCount"
            render={({ field, fieldState }) => (
              <FormItem>
                <ReservationFormLabel required>
                  {m.reservationOfficeDayCountLabel({}, { locale })}
                </ReservationFormLabel>
                <FormControl>
                  <OfficeDayCountInput
                    disabled={maximumDayCount === 0}
                    maximum={Math.max(1, maximumDayCount)}
                    name={field.name}
                    onBlur={field.onBlur}
                    onChange={field.onChange}
                    ref={field.ref}
                    value={field.value}
                    variant={fieldState.error ? "error" : "default"}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
      </fieldset>

      <div className="@container">
        <div className="grid gap-6 @3xl:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
          <FormField
            control={form.control}
            name="people"
            render={({ field, fieldState }) =>
              field.value === null ? (
                <div className="flex flex-col items-start gap-2">
                  <p className="text-sm font-semibold text-navy-blue/72">
                    {m.checkoutStatusSummarySeatsLabel({}, { locale })}: {seats}
                  </p>
                  <Button
                    onClick={() => {
                      field.onChange(initialReservationPeople);
                      form.setValue("seats", 1, { shouldDirty: true });
                    }}
                    type="button"
                    variant="secondary"
                  >
                    {m.officePeopleLabel({}, { locale })}
                  </Button>
                  {fieldState.error && (
                    <p role="alert">{fieldState.error.message}</p>
                  )}
                </div>
              ) : (
                <ReservationPeopleField
                  contact={
                    contactEmail
                      ? { name: contactName, email: contactEmail }
                      : undefined
                  }
                  error={
                    fieldState.error?.type ===
                    reservationInviteeRejectedErrorType.contact
                      ? undefined
                      : fieldState.error?.message
                  }
                  inputRef={field.ref}
                  labelId={peopleLabelId}
                  locale={locale}
                  onChange={(people) => {
                    field.onChange(people);
                    form.setValue("seats", getReservationPeopleSeats(people), {
                      shouldDirty: true,
                    });
                  }}
                  people={field.value}
                  seatCapacity={seatCapacity}
                />
              )
            }
          />

          <div className="flex flex-col gap-2" data-office-price="">
            <span className="text-sm font-semibold uppercase tracking-[0.14em] text-navy-blue/72">
              {m.officePeoplePriceLabel({}, { locale })}
            </span>
            <dl className="rounded-tile border border-aquamarine-green/25 bg-aquamarine-green/8 px-5 py-4 text-navy-blue">
              <div
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1"
                data-office-base-price=""
              >
                <dt className="font-semibold">{basePriceLabel}</dt>
                <dd>
                  {officeQuoteItem ? (
                    <ReservationAdvertisedPrice
                      amount={officeQuoteItem.accessAmount}
                      className="font-semibold"
                      locale={locale}
                    />
                  ) : (
                    <ReservationSkeletonBlock className="h-5 w-20 bg-aquamarine-green/15" />
                  )}
                </dd>
              </div>
              <div
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1"
                data-office-seats-price=""
              >
                <dt className="font-semibold">
                  {officeQuoteItem ? (
                    m.officePeoplePriceSeatLine(
                      {
                        count: seats,
                        seatPrice: formatMoney(
                          officeQuoteItem.seatAmount,
                          locale
                        ),
                      },
                      { locale }
                    )
                  ) : (
                    <ReservationSkeletonBlock className="h-5 w-32 bg-aquamarine-green/15" />
                  )}
                </dt>
                <dd>
                  {officeQuoteItem && (
                    <ReservationAdvertisedPrice
                      amount={getOfficeSeatsAmount({
                        seatAmount: officeQuoteItem.seatAmount,
                        seats,
                      })}
                      className="font-semibold"
                      locale={locale}
                    />
                  )}
                </dd>
              </div>
              <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-aquamarine-green/30 pt-3">
                <dt className="text-xl font-bold">
                  {m.officePeoplePriceTotal({}, { locale })}
                </dt>
                <dd>
                  {displayedTotal ? (
                    <ReservationAdvertisedPrice
                      {...displayedTotal}
                      className="text-xl font-bold"
                      locale={locale}
                    />
                  ) : (
                    <ReservationSkeletonBlock className="h-6 w-24 bg-aquamarine-green/15" />
                  )}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      </div>
    </ReservationCheckoutForm>
  );
}

export function OfficeReservationFormFallback({ locale }: { locale: Locale }) {
  return (
    <ReservationFormFallback
      label={m.reservationOfficeFormTitle({}, { locale })}
    >
      <div className="flex flex-col gap-y-2">
        <ReservationSkeletonBlock className="h-4 w-40" />
        <div className="grid gap-3 sm:grid-cols-2">
          <ReservationSkeletonField />
          <ReservationSkeletonField />
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <div className="space-y-2" data-office-people-fallback="">
          <ReservationSkeletonBlock className="h-4 w-40" />
          <ReservationSkeletonBlock className="h-44 w-full rounded-tile" />
        </div>
        <div className="space-y-2">
          <ReservationSkeletonBlock className="h-4 w-20" />
          <ReservationSkeletonBlock className="h-36 w-full rounded-tile bg-aquamarine-green/15" />
        </div>
      </div>
      <ReservationCustomerFieldsFallback />
      <ReservationSubmitFallback />
    </ReservationFormFallback>
  );
}
