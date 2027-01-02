"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import type { AdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { tableMinimumSeats } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { tableSelectionLink } from "@deskohub/workspace-domain/features/reservation/table-selection-link";
import { useQuery } from "@tanstack/react-query";
import { Option } from "effect";
import Image from "next/image";
import { type ReactNode, useId, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { getWorkspaceTableProductTitle } from "@/features/checkout/product-catalog.i18n";
import { type Locale, m } from "@/features/i18n";
import type { ReservationPageForm } from "@/features/reservation/components/create-reservation-page.server";
import { ReservationAdvertisedPrice } from "@/features/reservation/components/reservation-advertised-price";
import { ReservationCheckoutForm } from "@/features/reservation/components/reservation-checkout-form";
import type { ReservationEmailConfirmationValues } from "@/features/reservation/components/reservation-customer-fields";
import { ReservationFormDateInput } from "@/features/reservation/components/reservation-date-input";
import { ReservationFormCard } from "@/features/reservation/components/reservation-form-card";
import {
  ReservationFormFallback,
  ReservationSkeletonField,
  ReservationSubmitFallback,
} from "@/features/reservation/components/reservation-form-fallback";
import { ReservationFormLabel } from "@/features/reservation/components/reservation-form-label";
import { getReservationAdvertisedTotal } from "@/features/reservation/components/reservation-selection-summary";
import { useAdvertisedOptionPrices } from "@/features/reservation/components/use-advertised-option-prices";
import { useReservationAvailability } from "@/features/reservation/components/use-reservation-availability";
import {
  useReservationSelectionUrl,
  useWatchedSelection,
} from "@/features/reservation/components/use-reservation-selection-url";
import { getReservationCheckoutAvailability } from "@/features/reservation/reservation.i18n";
import { formatReservationDisplayDateTimeRange } from "@/features/reservation/reservation-date";
import {
  getTableAvailabilityQuery,
  getTableSlotsQuery,
  getWorkspaceAvailabilityRange,
} from "@/features/reservation/workspace-availability";
import { tableSlotsQueryOptions } from "@/features/reservation/workspace-availability-client";
import teamTableArtwork from "@/features/team-table/assets/team-table.png";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/components/ui/dialog";
import {
  FormControl,
  FormField,
  FormItem,
  FormMessage,
} from "@/shared/components/ui/form";
import { withPlainSpaces } from "@/shared/utils/date-time-format";
import {
  getTableBookingOrder,
  getTableBookingPeopleSeats,
  getTableBookingPriceRequest,
  getTableBookingUnemailedGuestCount,
  type TableBookingFormData,
  type TableBookingFormInput,
  tableBookingFormSchema,
  toSubmittedReservationPeople,
} from "../table-booking-form-values";
import {
  allTableSlotTimes,
  getMaximumTeamTableCapacity,
  getTableBookingSelection,
  getTableBookingTimes,
  getTableEndTimeOptions,
} from "../table-booking-selection";
import { TablePeopleField } from "./table-people-field";

type TableReservationFormProps = Omit<
  ReservationPageForm<readonly number[], TableBookingFormInput>,
  "checkoutPeopleSelection" | "heldPrice" | "pageData"
> & {
  readonly capacities: readonly number[];
  readonly priorDateUnavailable?: boolean;
};

const tableAdvertisedPrice = {
  isPrice: (
    price: AdvertisedPrice
  ): price is Extract<AdvertisedPrice, { kind: "table" }> =>
    price.kind === "table",
  amountOf: ({ quote }: Extract<AdvertisedPrice, { kind: "table" }>) =>
    getReservationAdvertisedTotal(quote.payment),
};

function TeamTableParty({ children }: { readonly children: ReactNode }) {
  return (
    <div className="@container">
      <div className="grid items-start gap-2 @min-[48rem]:grid-cols-[38%_minmax(0,1fr)] @min-[48rem]:gap-8">
        <Image
          alt=""
          src={teamTableArtwork}
          width={448}
          height={336}
          sizes="(min-width: 1200px) 416px, (min-width: 832px) 38vw, min(88vw, 352px)"
          className="mx-auto -mt-4 h-auto w-full max-w-88 @min-[48rem]:mt-4 @min-[48rem]:max-w-none"
        />
        {children}
      </div>
    </div>
  );
}

function TableBookingTimeSelect({
  disabled,
  disabledOptions,
  field,
  label,
  locale,
  nextDayFrom,
  options,
}: {
  readonly disabled?: boolean;
  readonly disabledOptions?: ReadonlySet<string>;
  readonly field: {
    readonly name: string;
    readonly value: string;
    readonly onBlur: () => void;
    readonly onChange: (value: string) => void;
    readonly ref: React.Ref<HTMLSelectElement>;
  };
  readonly label: string;
  readonly locale: Locale;
  readonly nextDayFrom?: string;
  readonly options: readonly string[];
}) {
  const getTimeLabel = (time: string) => {
    const formatted = withPlainSpaces(
      Temporal.PlainTime.from(time).toLocaleString(locale, {
        timeStyle: "short",
      })
    );
    return nextDayFrom && time <= nextDayFrom
      ? m.reservationTableTimeNextDay({ time: formatted }, { locale })
      : formatted;
  };
  return (
    <FormItem>
      <ReservationFormLabel required>{label}</ReservationFormLabel>
      <FormControl>
        <select
          {...field}
          className="h-13 w-full rounded-xl border border-navy-blue/20 bg-white px-3 text-navy-blue focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-burned-orange disabled:opacity-60"
          disabled={disabled}
          onChange={(event) => field.onChange(event.target.value)}
          required
          value={field.value}
        >
          <option value="">{label}</option>
          {field.value && !options.includes(field.value) && (
            <option disabled value={field.value}>
              {getTimeLabel(field.value)}
            </option>
          )}
          {options.map((time) => (
            <option
              disabled={disabledOptions?.has(time)}
              key={time}
              value={time}
            >
              {getTimeLabel(time)}
            </option>
          ))}
        </select>
      </FormControl>
      <FormMessage />
    </FormItem>
  );
}

export function TableReservationForm({
  capacities,
  checkoutCustomer,
  checkoutSessionId,
  initialAdvertisedPrices,
  initialAvailability,
  initialValues,
  locale,
  priorDateUnavailable,
  replacementToken: initialReplacementToken,
  submittedCode,
  today,
}: TableReservationFormProps) {
  const [replacementToken, setReplacementToken] = useState(
    initialReplacementToken
  );
  const form = useForm<
    TableBookingFormInput & ReservationEmailConfirmationValues,
    unknown,
    TableBookingFormData
  >({
    defaultValues: initialValues,
    resolver: effectSchemaResolver(tableBookingFormSchema(locale)),
    mode: "onBlur",
    reValidateMode: "onChange",
  });
  const peopleLabelId = useId();
  const [accessCodeModalOpen, setAccessCodeModalOpen] = useState(false);
  const accessCodeModalResolverRef = useRef<
    ((confirmed: boolean) => void) | null
  >(null);
  const [name, email, people] = useWatch({
    control: form.control,
    name: ["name", "email", "people"],
  });
  const selection = useWatchedSelection(tableSelectionLink, form.control);
  const { date, startTime, endTime } = selection;
  const maxCapacity = getMaximumTeamTableCapacity(capacities);
  const seats = getTableBookingPeopleSeats(people);
  const unemailedGuestCount = getTableBookingUnemailedGuestCount(people);
  const hasCapacity = maxCapacity >= tableMinimumSeats;
  const querySeats = hasCapacity
    ? Math.max(tableMinimumSeats, Math.min(seats, maxCapacity))
    : 0;
  const effectiveSelection = { ...selection, seats: querySeats };
  useReservationSelectionUrl(tableSelectionLink, effectiveSelection);

  const calendarQuery = hasCapacity
    ? getTableAvailabilityQuery({ today, seats: querySeats })
    : undefined;
  const calendar = useReservationAvailability(calendarQuery, {
    initialAvailability,
    replacementToken,
  });
  const unavailableDates = new Set(calendar.availability?.unavailableDates);
  const dateUnavailable = unavailableDates.has(date);
  const slotsQuery =
    !hasCapacity || dateUnavailable
      ? undefined
      : Option.getOrUndefined(getTableSlotsQuery(effectiveSelection));
  const slots = useQuery(
    tableSlotsQueryOptions({ query: slotsQuery, replacementToken })
  );
  const slotAvailability = slots.isError ? undefined : slots.data;
  const { startTimes, endTimes } = getTableBookingTimes(
    slotAvailability,
    effectiveSelection
  );
  const hasSlotAvailability = Boolean(slotAvailability);
  const availableStartSet = new Set(startTimes);
  const availableEndSet = new Set(endTimes);
  const endTimeOptions = getTableEndTimeOptions(startTime);
  const disabledStartOptions = hasSlotAvailability
    ? new Set(allTableSlotTimes.filter((time) => !availableStartSet.has(time)))
    : undefined;
  const disabledEndOptions = hasSlotAvailability
    ? new Set(endTimeOptions.filter((time) => !availableEndSet.has(time)))
    : undefined;
  const slotUnavailable =
    Boolean(slotAvailability) &&
    (startTimes.length === 0 ||
      (startTime !== "" && !startTimes.includes(startTime)) ||
      (endTime !== "" && !endTimes.includes(endTime)));
  const slotsRetrying = slots.isError && slots.isFetching;
  const isPending =
    calendar.isPending ||
    Boolean(slotsQuery && (slots.isPending || slotsRetrying));
  const isError = calendar.isError || (slots.isError && !slotsRetrying);
  const isUnavailable = !isError && (dateUnavailable || slotUnavailable);
  const availability = getReservationCheckoutAvailability({
    isError,
    isPending,
    locale,
    unavailable: isUnavailable
      ? { date, reservation: { kind: "table" } }
      : undefined,
  });

  const request = hasCapacity
    ? getTableBookingPriceRequest(effectiveSelection, {
        locale,
        submittedCode,
      })
    : undefined;
  const title = getWorkspaceTableProductTitle(locale);
  const advertisedPrices = useAdvertisedOptionPrices({
    family: tableAdvertisedPrice,
    initialAdvertisedPrices,
    productLabel: title,
    requests: request ? [request] : [],
    selected: request,
  });
  const selectedPrice = advertisedPrices.selectedPrice;
  const interval = request?.reservation.details;

  const resolveAccessCodeModal = (confirmed: boolean) => {
    setAccessCodeModalOpen(false);
    const resolve = accessCodeModalResolverRef.current;
    accessCodeModalResolverRef.current = null;
    resolve?.(confirmed);
  };

  const confirmSelection = () =>
    unemailedGuestCount === 0
      ? Promise.resolve(true)
      : new Promise<boolean>((resolve) => {
          accessCodeModalResolverRef.current = resolve;
          setAccessCodeModalOpen(true);
        });

  return (
    <>
      <ReservationCheckoutForm
        advertisedPrice={advertisedPrices.checkout}
        availability={{
          ...availability,
          requested: interval && { ...interval, kind: "table" },
        }}
        checkoutCustomer={checkoutCustomer}
        checkoutSessionId={checkoutSessionId}
        confirmSelection={confirmSelection}
        fields={{
          // Trigger the array too so React Hook Form retains nested row errors on this single controlled field.
          selection: [
            ...tableSelectionLink.params,
            "people",
            "people.visitors",
          ],
          emailConfirmation: "emailConfirmation",
          marketingConsent: { name: "marketingConsent", value: true },
        }}
        form={form}
        getReservation={getTableBookingOrder}
        locale={locale}
        onHoldPrepared={setReplacementToken}
        selection={{
          kind: "table",
          // A quote cannot supply new guests or decide which existing guests to drop.
          canApply: (params) => {
            const requested = tableSelectionLink.read(params).seats;
            return (
              requested ===
                getTableBookingPeopleSeats(form.getValues("people")) &&
              requested <= maxCapacity
            );
          },
          fromSearchParams: (searchParams, visit) => {
            const linked = getTableBookingSelection(
              tableSelectionLink.read(searchParams),
              {
                capacities,
                today,
              }
            );
            for (const field of tableSelectionLink.params)
              visit(field, linked[field]);
          },
        }}
        space={{
          checkoutExtras: ({ people }) => ({
            people: toSubmittedReservationPeople(people),
          }),
          contactExtras: ({ people }) => ({
            officeSelection: {
              kind: "people",
              people: toSubmittedReservationPeople(people),
            },
          }),
        }}
        selectionSummary={{
          reservationTitle: title,
          rows: [
            {
              label: m.checkoutStatusSummarySeatsLabel({}, { locale }),
              value: seats,
            },
            ...(interval
              ? [
                  {
                    label: m.checkoutStatusSummaryDateLabel({}, { locale }),
                    value: withPlainSpaces(
                      formatReservationDisplayDateTimeRange(
                        Temporal.Instant.from(interval.startsAt),
                        Temporal.Instant.from(interval.endsAt),
                        locale
                      )
                    ),
                  },
                ]
              : []),
          ],
        }}
      >
        <TeamTableParty>
          <FormField
            control={form.control}
            name="people"
            render={({ field, fieldState }) => (
              <FormItem data-table-reservation-form="">
                <TablePeopleField
                  contact={email ? { name, email } : undefined}
                  error={fieldState.error?.message}
                  labelId={peopleLabelId}
                  locale={locale}
                  onChange={(nextPeople) => {
                    const nextSeats = getTableBookingPeopleSeats(nextPeople);
                    field.onChange(nextPeople);
                    if (nextSeats !== seats) {
                      form.setValue("seats", nextSeats);
                      form.setValue("startTime", "");
                      form.setValue("endTime", "");
                    }
                  }}
                  people={field.value}
                  seatCapacity={maxCapacity}
                  visitorErrors={field.value.visitors.map(
                    (_, index) =>
                      form.getFieldState(`people.visitors.${index}.email`).error
                        ?.message
                  )}
                />
              </FormItem>
            )}
          />
        </TeamTableParty>

        {priorDateUnavailable && !startTime && (
          <p className="text-sm text-navy-blue/72">
            {m.reservationTableRestoredPastDate({}, { locale })}
          </p>
        )}
        <div className="grid gap-4 sm:grid-cols-3">
          <FormField
            control={form.control}
            name="date"
            render={({ field }) => (
              <FormItem>
                <ReservationFormLabel required>
                  {m.reservationDateLabel({}, { locale })}
                </ReservationFormLabel>
                <ReservationFormDateInput
                  {...field}
                  disabled={!hasCapacity}
                  label={m.reservationDateLabel({}, { locale })}
                  locale={locale}
                  maximum={
                    calendarQuery?.to ?? getWorkspaceAvailabilityRange(today).to
                  }
                  minimum={today}
                  onChange={(value) => {
                    if (value === field.value) return;
                    field.onChange(value);
                    form.setValue("startTime", "");
                    form.setValue("endTime", "");
                  }}
                  unavailableDates={unavailableDates}
                />
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="startTime"
            render={({ field }) => (
              <TableBookingTimeSelect
                disabled={!hasCapacity || dateUnavailable}
                disabledOptions={disabledStartOptions}
                field={{
                  ...field,
                  onChange: (value) => {
                    field.onChange(value);
                    form.setValue("endTime", "");
                  },
                }}
                label={m.reservationTableChooseStart({}, { locale })}
                locale={locale}
                options={allTableSlotTimes}
              />
            )}
          />
          <FormField
            control={form.control}
            name="endTime"
            render={({ field }) => (
              <TableBookingTimeSelect
                disabled={!hasCapacity || dateUnavailable || !startTime}
                disabledOptions={disabledEndOptions}
                field={field}
                label={m.reservationTableChooseEnd({}, { locale })}
                locale={locale}
                nextDayFrom={startTime}
                options={endTimeOptions}
              />
            )}
          />
        </div>
        <p className="text-sm text-navy-blue/72 empty:sr-only" role="status">
          {!isPending && availability.unavailableMessage}
        </p>
        <div className="empty:sr-only" role="status">
          {selectedPrice && (
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-navy-blue">
              <dt className="font-semibold">
                {m.officePeoplePriceTotal({}, { locale })}
              </dt>
              <dd>
                {advertisedPrices.checkout.total && (
                  <ReservationAdvertisedPrice
                    {...advertisedPrices.checkout.total}
                    locale={locale}
                  />
                )}
              </dd>
            </dl>
          )}
        </div>
      </ReservationCheckoutForm>

      <Dialog
        onOpenChange={(open) => {
          if (!open) resolveAccessCodeModal(false);
        }}
        open={accessCodeModalOpen}
      >
        <DialogContent locale={locale}>
          <DialogHeader>
            <DialogTitle>
              {m.reservationTableAccessCodeModalTitle({}, { locale })}
            </DialogTitle>
            <DialogDescription>
              {m.reservationTableAccessCodeModalUnemailedNote(
                { count: unemailedGuestCount },
                { locale }
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              onClick={() => resolveAccessCodeModal(false)}
              type="button"
              variant="secondary"
            >
              {m.reservationTableAccessCodeModalBack({}, { locale })}
            </Button>
            <Button
              data-table-access-code-confirm=""
              onClick={() => resolveAccessCodeModal(true)}
              type="button"
            >
              {m.reservationTableAccessAcknowledge({}, { locale })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function TableReservationFormUnavailable({
  locale,
  inventoryUnavailable,
}: {
  readonly locale: Locale;
  readonly inventoryUnavailable: boolean;
}) {
  const title = getWorkspaceTableProductTitle(locale);
  return (
    <ReservationFormCard ariaLabel={title}>
      <p className="text-navy-blue">
        {inventoryUnavailable
          ? m.reservationTableInventoryError({}, { locale })
          : m.reservationTableNoSizes({}, { locale })}
      </p>
    </ReservationFormCard>
  );
}

export function TableReservationFormFallback({
  locale,
}: {
  readonly locale: Locale;
}) {
  return (
    <ReservationFormFallback
      label={m.reservationAvailabilityLoading({}, { locale })}
    >
      <TeamTableParty>
        <ReservationSkeletonField />
      </TeamTableParty>
      <div className="grid gap-4 sm:grid-cols-3">
        <ReservationSkeletonField />
        <ReservationSkeletonField />
        <ReservationSkeletonField />
      </div>
      <ReservationSubmitFallback />
    </ReservationFormFallback>
  );
}
