"use client";

import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import type { FormEvent } from "react";
import { Controller, useForm } from "react-hook-form";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceTableProductTitle,
} from "@/features/checkout/product-catalog.i18n";
import { Button } from "@/shared/components/ui/button";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { AdministrationLink as Link } from "./admin-link";
import {
  type AdministrationHref,
  administrationHref,
} from "./administration-href";
import { type BookingListQuery, bookingListQuery } from "./booking-list-query";
import {
  type CustomerListQuery,
  customerListQuery,
} from "./customer-list-query";
import { getAdministrationCustomerMarketingConsentLabel } from "./customer-presentation";
import {
  AdministrationFilterDateField,
  AdministrationFilterField,
  AdministrationFilterForm,
  AdministrationFilterSelect,
} from "./filter-controls";
import { m } from "./i18n";
import {
  type OperationListQuery,
  operationListQuery,
} from "./operation-list-query";
import { type OrderListQuery, orderListQuery } from "./order-list-query";
import {
  nexiOperationChannels,
  nexiOperationTypes,
} from "./payment-administration-filters";
import { getProviderValueLabel } from "./payment-presentation";
import type {
  AdministrationReservationClosedDateRange,
  AdministrationReservationDateRange,
} from "./reservation-date-range";
import {
  type ReservationListQuery,
  reservationListQuery,
} from "./reservation-list-query";

type ReservationDateShortcuts = {
  readonly today: AdministrationReservationClosedDateRange;
  readonly upcoming: AdministrationReservationDateRange;
  readonly past: AdministrationReservationDateRange;
};

/** Links that apply a common reservation start-date range to a list. */
function ReservationDateShortcutLinks({
  getHref,
  shortcuts,
}: {
  readonly getHref: (
    range: AdministrationReservationDateRange
  ) => AdministrationHref;
  readonly shortcuts: ReservationDateShortcuts;
}) {
  const locale = useRouteLocale();
  return (
    <nav
      aria-label={m.administrationFilterReservationShortcuts({}, { locale })}
      className="flex flex-wrap items-center gap-2"
    >
      {(
        [
          [
            "today",
            m.administrationFilterReservationToday({}, { locale }),
            shortcuts.today,
          ],
          [
            "upcoming",
            m.administrationFilterReservationUpcoming({}, { locale }),
            shortcuts.upcoming,
          ],
          [
            "past",
            m.administrationFilterReservationPast({}, { locale }),
            shortcuts.past,
          ],
        ] as const
      ).map(([id, label, range]) => (
        <Button asChild key={id} size="sm" variant="secondary" wrap>
          <Link href={getHref(range)}>{label}</Link>
        </Button>
      ))}
    </nav>
  );
}

/** Standalone filter forms wrap their fields, so a date field gets a width. */
const standaloneDateFieldClassName = "w-full sm:w-52";

/** A list's apply button, beside a link clearing every filter once any is set. */
export function AdministrationFilterActions({
  clearHref,
  filtered,
}: {
  readonly clearHref: AdministrationHref;
  readonly filtered: boolean;
}) {
  const locale = useRouteLocale();
  return (
    <fieldset
      aria-label={m.administrationFilterActions({}, { locale })}
      className="flex min-w-0 flex-wrap items-center justify-end gap-2 border-0 p-0"
    >
      {filtered && (
        <Button asChild size="md" variant="ghost" wrap>
          <Link href={clearHref}>
            {m.administrationFilterClear({}, { locale })}
          </Link>
        </Button>
      )}
      <Button size="md" type="submit" wrap>
        {m.administrationFilterApply({}, { locale })}
      </Button>
    </fieldset>
  );
}

/** Whether the reservation list narrows anything beyond its default start date. */
const isReservationListFiltered = (
  query: ReservationListQuery,
  defaultFrom: string
) =>
  Boolean(
    query.customerId ||
      query.from !== defaultFrom ||
      query.status ||
      query.to ||
      query.type
  );

export function OrdersAdministrationFilterForm({
  query,
}: {
  readonly query: OrderListQuery;
}) {
  const locale = useRouteLocale();
  const values = orderListQuery.formValues(query);
  const form = useForm({
    defaultValues: values,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: standardSchemaResolver(orderListQuery.formSchema),
    values,
  });

  return (
    <AdministrationFilterForm
      action={administrationHref("/[locale]/admin/orders")}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        const nativeForm = event.currentTarget;
        void form.handleSubmit(() => nativeForm.submit())(event);
      }}
      variant="standalone"
    >
      <Controller
        control={form.control}
        name="from"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            className={standaloneDateFieldClassName}
            id="order-from"
            label={m.administrationFilterFrom({}, { locale })}
          />
        )}
      />
      <Controller
        control={form.control}
        name="to"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            className={standaloneDateFieldClassName}
            id="order-to"
            label={m.administrationFilterTo({}, { locale })}
          />
        )}
      />
      <Button size="md" type="submit" wrap>
        {m.administrationFilterShowOrders({}, { locale })}
      </Button>
    </AdministrationFilterForm>
  );
}

export function BookingsAdministrationFilterForm({
  query,
}: {
  readonly query: BookingListQuery;
}) {
  const locale = useRouteLocale();
  const values = bookingListQuery.formValues(query);
  const form = useForm({
    defaultValues: values,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: standardSchemaResolver(bookingListQuery.formSchema),
    values,
  });

  return (
    <AdministrationFilterForm
      action={administrationHref("/[locale]/admin/bookings")}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        const nativeForm = event.currentTarget;
        void form.handleSubmit(() => nativeForm.submit())(event);
      }}
      variant="standalone"
    >
      <Controller
        control={form.control}
        name="date"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            className={standaloneDateFieldClassName}
            id="booking-date"
            label={m.administrationFilterBookingDate({}, { locale })}
            required
          />
        )}
      />
      <input {...form.register("sort")} type="hidden" value={values.sort} />
      <input
        {...form.register("direction")}
        type="hidden"
        value={values.direction}
      />
      <Button size="md" type="submit" wrap>
        {m.administrationFilterShowBookings({}, { locale })}
      </Button>
    </AdministrationFilterForm>
  );
}

export function OperationsAdministrationFilterForm({
  query,
}: {
  readonly query: OperationListQuery;
}) {
  const locale = useRouteLocale();
  const values = operationListQuery.formValues(query);
  const form = useForm({
    defaultValues: values,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: standardSchemaResolver(operationListQuery.formSchema),
    values,
  });

  return (
    <AdministrationFilterForm
      action={administrationHref("/[locale]/admin/operations")}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        const nativeForm = event.currentTarget;
        void form.handleSubmit(() => nativeForm.submit())(event);
      }}
      variant="standalone"
    >
      <Controller
        control={form.control}
        name="from"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            className={standaloneDateFieldClassName}
            id="operation-from"
            label={m.administrationFilterFrom({}, { locale })}
          />
        )}
      />
      <Controller
        control={form.control}
        name="to"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            className={standaloneDateFieldClassName}
            id="operation-to"
            label={m.administrationFilterTo({}, { locale })}
          />
        )}
      />
      <AdministrationFilterField
        htmlFor="operation-channel"
        label={m.administrationFilterOperationOrigin({}, { locale })}
      >
        <AdministrationFilterSelect
          {...form.register("channel")}
          aria-invalid={form.formState.errors.channel ? true : undefined}
          defaultValue={values.channel}
          id="operation-channel"
        >
          <option value="">
            {m.administrationFilterOperationAll({}, { locale })}
          </option>
          {nexiOperationChannels.map((channel) => (
            <option key={channel} value={channel}>
              {getProviderValueLabel(channel, locale)}
            </option>
          ))}
        </AdministrationFilterSelect>
      </AdministrationFilterField>
      <AdministrationFilterField
        htmlFor="operation-operationType"
        label={m.administrationFilterOperationType({}, { locale })}
      >
        <AdministrationFilterSelect
          {...form.register("operationType")}
          aria-invalid={form.formState.errors.operationType ? true : undefined}
          defaultValue={values.operationType}
          id="operation-operationType"
        >
          <option value="">
            {m.administrationFilterOperationAll({}, { locale })}
          </option>
          {nexiOperationTypes.map((operationType) => (
            <option key={operationType} value={operationType}>
              {getProviderValueLabel(operationType, locale)}
            </option>
          ))}
        </AdministrationFilterSelect>
      </AdministrationFilterField>
      <Button size="md" type="submit" wrap>
        {m.administrationFilterShowOperations({}, { locale })}
      </Button>
    </AdministrationFilterForm>
  );
}

export function ReservationsAdministrationFilterForm({
  defaultFrom,
  query,
  shortcuts,
}: {
  readonly defaultFrom: string;
  readonly query: ReservationListQuery;
  readonly shortcuts: ReservationDateShortcuts;
}) {
  const locale = useRouteLocale();
  const values = reservationListQuery.formValues(query);
  const form = useForm({
    defaultValues: values,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: standardSchemaResolver(reservationListQuery.formSchema),
    values,
  });

  return (
    <AdministrationFilterForm
      action={administrationHref("/[locale]/admin/reservations")}
      className="2xl:grid-cols-[10rem_12rem_13rem_13rem]"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        const nativeForm = event.currentTarget;
        void form.handleSubmit(() => nativeForm.submit())(event);
      }}
    >
      <AdministrationFilterField
        htmlFor="reservation-status"
        label={m.administrationFilterReservationStatus({}, { locale })}
      >
        <AdministrationFilterSelect
          {...form.register("status")}
          aria-invalid={form.formState.errors.status ? true : undefined}
          defaultValue={values.status}
          id="reservation-status"
        >
          <option value="">
            {m.administrationFilterReservationStatusAll({}, { locale })}
          </option>
          <option value="in_progress">
            {m.administrationFilterReservationStatusInProgress({}, { locale })}
          </option>
          <option value="complete">
            {m.administrationFilterReservationStatusComplete({}, { locale })}
          </option>
          <option value="cancelled">
            {m.administrationFilterReservationStatusCancelled({}, { locale })}
          </option>
          <option value="needs_refund">
            {m.administrationFilterReservationStatusNeedsRefund({}, { locale })}
          </option>
          <option value="needs_attention">
            {m.administrationFilterReservationStatusNeedsAttention(
              {},
              { locale }
            )}
          </option>
        </AdministrationFilterSelect>
      </AdministrationFilterField>
      <AdministrationFilterField
        htmlFor="reservation-type"
        label={m.administrationFilterReservationType({}, { locale })}
      >
        <AdministrationFilterSelect
          {...form.register("type")}
          aria-invalid={form.formState.errors.type ? true : undefined}
          defaultValue={values.type}
          id="reservation-type"
        >
          <option value="">
            {m.administrationFilterReservationTypeAll({}, { locale })}
          </option>
          <option value="cowork">
            {m.administrationFilterReservationTypeCowork({}, { locale })}
          </option>
          <option value="meeting-room">
            {getWorkspaceMeetingRoomProductTitle(locale)}
          </option>
          <option value="office">
            {getWorkspaceOfficeProductTitle(locale)}
          </option>
          <option value="table">{getWorkspaceTableProductTitle(locale)}</option>
        </AdministrationFilterSelect>
      </AdministrationFilterField>
      <Controller
        control={form.control}
        name="from"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            id="reservation-date-from"
            label={m.administrationFilterReservationFrom({}, { locale })}
          />
        )}
      />
      <Controller
        control={form.control}
        name="to"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            id="reservation-date-to"
            label={m.administrationFilterReservationTo({}, { locale })}
          />
        )}
      />
      {values.customerId && (
        <input
          {...form.register("customerId")}
          type="hidden"
          value={values.customerId}
        />
      )}
      <input {...form.register("sort")} type="hidden" value={values.sort} />
      <input
        {...form.register("direction")}
        type="hidden"
        value={values.direction}
      />
      <div className="flex flex-col gap-3 sm:col-span-2 sm:flex-row sm:items-center sm:justify-between 2xl:col-span-4">
        <ReservationDateShortcutLinks
          getHref={(range) =>
            reservationListQuery.href({
              ...query,
              from: range.from,
              to: range.to,
            })
          }
          shortcuts={shortcuts}
        />
        <AdministrationFilterActions
          clearHref={administrationHref("/[locale]/admin/reservations")}
          filtered={isReservationListFiltered(query, defaultFrom)}
        />
      </div>
    </AdministrationFilterForm>
  );
}

export function CustomersAdministrationFilterForm({
  query,
  shortcuts,
}: {
  readonly query: CustomerListQuery;
  readonly shortcuts: ReservationDateShortcuts;
}) {
  const locale = useRouteLocale();
  const values = customerListQuery.formValues(query);
  const form = useForm({
    defaultValues: values,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: standardSchemaResolver(customerListQuery.formSchema),
    values,
  });

  return (
    <AdministrationFilterForm
      action={administrationHref("/[locale]/admin/customers")}
      className="2xl:grid-cols-[12rem_13rem_13rem]"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        const nativeForm = event.currentTarget;
        void form.handleSubmit(() => nativeForm.submit())(event);
      }}
    >
      <AdministrationFilterField
        className="sm:col-span-2 2xl:col-span-1"
        htmlFor="customer-marketing-consent"
        label={m.administrationFilterCustomerMarketingConsent({}, { locale })}
      >
        <AdministrationFilterSelect
          {...form.register("marketingConsent")}
          aria-invalid={
            form.formState.errors.marketingConsent ? true : undefined
          }
          defaultValue={values.marketingConsent}
          id="customer-marketing-consent"
        >
          <option value="">
            {m.administrationFilterCustomerMarketingConsentAll({}, { locale })}
          </option>
          {customerListQuery.marketingConsentStates.map((state) => (
            <option key={state} value={state}>
              {getAdministrationCustomerMarketingConsentLabel(state, locale)}
            </option>
          ))}
        </AdministrationFilterSelect>
      </AdministrationFilterField>
      <Controller
        control={form.control}
        name="from"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            id="customer-reservation-from"
            label={m.administrationFilterCustomerReservationFrom(
              {},
              { locale }
            )}
          />
        )}
      />
      <Controller
        control={form.control}
        name="to"
        render={({ field, fieldState }) => (
          <AdministrationFilterDateField
            {...field}
            aria-invalid={fieldState.invalid || undefined}
            id="customer-reservation-to"
            label={m.administrationFilterCustomerReservationTo({}, { locale })}
          />
        )}
      />
      <input {...form.register("sort")} type="hidden" value={values.sort} />
      <input
        {...form.register("direction")}
        type="hidden"
        value={values.direction}
      />
      <div className="flex flex-col gap-3 sm:col-span-2 sm:flex-row sm:items-center sm:justify-between 2xl:col-span-3">
        <ReservationDateShortcutLinks
          getHref={(range) =>
            customerListQuery.href({
              ...query,
              from: range.from,
              to: range.to,
            })
          }
          shortcuts={shortcuts}
        />
        <AdministrationFilterActions
          clearHref={administrationHref("/[locale]/admin/customers")}
          filtered={Boolean(query.from || query.to || query.marketingConsent)}
        />
      </div>
    </AdministrationFilterForm>
  );
}
