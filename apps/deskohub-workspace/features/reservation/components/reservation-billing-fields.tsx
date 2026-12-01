"use client";

import type { InvoiceBuyerAddressInput } from "@deskohub/workspace-domain/features/accounting/billing-identity";
import { invoiceCountryCodes } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import {
  defaultReservationBillingSelection,
  emptyBusinessBillingSelection,
  emptyRequestedPersonalBillingSelection,
  type ReservationBillingSelectionInput,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { getName } from "country-list";
import { Info } from "lucide-react";
import { useSyncExternalStore } from "react";
import { type FieldPathByValue, useFormContext } from "react-hook-form";
import { type Locale, m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { Checkbox } from "@/shared/components/ui/checkbox";
import {
  FormControl,
  FormField,
  FormItem,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input, inputVariants } from "@/shared/components/ui/input";
import { Switch } from "@/shared/components/ui/switch";
import { Tooltip } from "@/shared/components/ui/tooltip";
import { ReservationFormLabel } from "./reservation-form-label";

type ReservationBillingFormValues = {
  readonly billing: ReservationBillingSelectionInput;
  readonly address?: InvoiceBuyerAddressInput;
};

type BillingFieldName = FieldPathByValue<
  ReservationBillingFormValues,
  string | undefined
>;

const stableInvoiceCountries = invoiceCountryCodes.map((code) => ({
  code,
  name: getName(code) ?? code,
}));
const localizedInvoiceCountries = new Map<
  Locale,
  typeof stableInvoiceCountries
>();
const subscribeToCountryNames = () => () => {};

const getLocalizedInvoiceCountries = (locale: Locale) => {
  const cached = localizedInvoiceCountries.get(locale);
  if (cached) return cached;
  const displayNames = new Intl.DisplayNames([locale], { type: "region" });
  const countries = invoiceCountryCodes
    .map((code) => ({ code, name: displayNames.of(code) ?? code }))
    .sort((left, right) => left.name.localeCompare(right.name, locale));
  localizedInvoiceCountries.set(locale, countries);
  return countries;
};

export function ReservationBillingFields({
  locale,
}: {
  readonly locale: Locale;
}) {
  const { control } = useFormContext<ReservationBillingFormValues>();

  return (
    <FormField
      control={control}
      name="billing"
      render={({ field }) => {
        const billing = field.value ?? defaultReservationBillingSelection;
        const isBusiness = billing.purpose === "business";
        const invoiceRequested = isBusiness || billing.invoice === "requested";

        return (
          <FormItem>
            <fieldset>
              <legend className="sr-only">
                {m.reservationPurposeLabel({}, { locale })}
              </legend>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                <div className="flex items-center gap-2">
                  <Switch
                    checked={isBusiness}
                    id="reservation-business-use"
                    onCheckedChange={(checked) =>
                      field.onChange(
                        checked
                          ? emptyBusinessBillingSelection
                          : defaultReservationBillingSelection
                      )
                    }
                  />
                  <label
                    className="cursor-pointer text-sm font-semibold text-navy-blue/76"
                    htmlFor="reservation-business-use"
                  >
                    {m.reservationPurposeBusinessLabel({}, { locale })}
                  </label>
                  <Tooltip
                    collisionPadding={16}
                    contentClassName="w-[min(20rem,calc(100vw-2rem))]"
                    trigger={
                      <Button
                        aria-label={m.reservationBusinessUseTooltip(
                          {},
                          { locale }
                        )}
                        className="shrink-0"
                        size="icon-sm"
                        tone="muted"
                        type="button"
                        variant="ghost"
                      >
                        <Info aria-hidden="true" className="size-4" />
                      </Button>
                    }
                  >
                    {m.reservationBusinessUseTooltip({}, { locale })}
                  </Tooltip>
                </div>

                <label
                  className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-navy-blue/76 data-[disabled]:cursor-not-allowed"
                  data-disabled={isBusiness ? "" : undefined}
                  htmlFor="reservation-create-invoice"
                >
                  <Checkbox
                    checked={invoiceRequested}
                    disabled={isBusiness}
                    id="reservation-create-invoice"
                    onCheckedChange={(checked) =>
                      field.onChange(
                        checked
                          ? emptyRequestedPersonalBillingSelection
                          : defaultReservationBillingSelection
                      )
                    }
                  />
                  <span>{m.reservationCreateInvoiceLabel({}, { locale })}</span>
                </label>
              </div>
            </fieldset>

            {invoiceRequested && (
              <section
                aria-labelledby="reservation-billing-details-heading"
                className="mt-5 space-y-5 rounded-[1.4rem] border border-navy-blue/10 bg-navy-blue/2.5 p-4 sm:p-5"
              >
                <h3
                  className="text-sm font-semibold uppercase tracking-[0.14em] text-navy-blue/72"
                  id="reservation-billing-details-heading"
                >
                  {m.reservationBillingDetailsLabel({}, { locale })}
                </h3>
                {isBusiness && <BusinessFields locale={locale} />}
                <ReservationBillingAddressFields
                  address={
                    isBusiness ? "billing.buyer.address" : "billing.address"
                  }
                  locale={locale}
                />
              </section>
            )}
          </FormItem>
        );
      }}
    />
  );
}

function BusinessFields({ locale }: { readonly locale: Locale }) {
  return (
    <div className="grid gap-5 sm:grid-cols-2">
      <BillingTextField
        autoComplete="organization"
        label={m.reservationBillingCompanyNameLabel({}, { locale })}
        name="billing.buyer.legalName"
      />
      <BillingTextField
        label={m.reservationBillingCompanyIdLabel({}, { locale })}
        name="billing.buyer.companyId"
      />
      <BillingTextField
        label={m.reservationBillingVatIdLabel({}, { locale })}
        name="billing.buyer.vatId"
        optional
      />
    </div>
  );
}

export function ReservationBillingAddressFields({
  address,
  locale,
}: {
  readonly address: "address" | "billing.address" | "billing.buyer.address";
  readonly locale: Locale;
}) {
  return (
    <div className="grid gap-5 sm:grid-cols-2">
      <BillingTextField
        autoComplete="address-line1"
        label={m.reservationBillingAddressLine1Label({}, { locale })}
        name={`${address}.line1` as const}
      />
      <BillingTextField
        autoComplete="address-line2"
        label={m.reservationBillingAddressLine2Label({}, { locale })}
        name={`${address}.line2` as const}
        optional
      />
      <BillingTextField
        autoComplete="address-level2"
        label={m.reservationBillingCityLabel({}, { locale })}
        name={`${address}.city` as const}
      />
      <BillingTextField
        autoComplete="postal-code"
        label={m.reservationBillingPostalCodeLabel({}, { locale })}
        name={`${address}.postalCode` as const}
      />
      <BillingCountryField
        label={m.reservationBillingCountryLabel({}, { locale })}
        locale={locale}
        name={`${address}.country` as const}
      />
    </div>
  );
}

function BillingCountryField({
  label,
  locale,
  name,
}: {
  readonly label: string;
  readonly locale: Locale;
  readonly name: BillingFieldName;
}) {
  const { control } = useFormContext<ReservationBillingFormValues>();
  const countries = useSyncExternalStore(
    subscribeToCountryNames,
    () => getLocalizedInvoiceCountries(locale),
    () => stableInvoiceCountries
  );

  return (
    <FormField
      control={control}
      name={name}
      render={({ field, fieldState }) => (
        <FormItem>
          <ReservationFormLabel required>{label}</ReservationFormLabel>
          <FormControl>
            <select
              {...field}
              autoComplete="country"
              className={inputVariants({
                variant: fieldState.error ? "error" : "default",
              })}
              required
            >
              {countries.map((country) => (
                <option key={country.code} value={country.code}>
                  {country.name}
                </option>
              ))}
            </select>
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function BillingTextField({
  autoComplete,
  label,
  name,
  optional = false,
}: {
  readonly autoComplete?: string;
  readonly label: string;
  readonly name: BillingFieldName;
  readonly optional?: boolean;
}) {
  const { control } = useFormContext<ReservationBillingFormValues>();

  return (
    <FormField
      control={control}
      name={name}
      render={({ field, fieldState }) => (
        <FormItem>
          <ReservationFormLabel required={!optional}>
            {label}
          </ReservationFormLabel>
          <FormControl>
            <Input
              {...field}
              autoComplete={autoComplete}
              onChange={(event) =>
                field.onChange(
                  optional && !event.target.value.trim()
                    ? undefined
                    : event.target.value
                )
              }
              required={!optional}
              value={field.value ?? ""}
              variant={fieldState.error ? "error" : "default"}
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
