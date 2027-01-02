"use client";

import {
  AdministrationInvoiceDeliveryProgress,
  AdministrationInvoiceNumberSearch,
  AdministrationInvoicePaymentStatus,
} from "@deskohub/workspace-admin-api";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { Option, Schema } from "effect";
import { useRouter } from "next/navigation";
import type { FormEvent } from "react";
import { useForm } from "react-hook-form";
import { AdministrationLink as Link } from "@/features/administration/admin-link";
import {
  administrationHref,
  localizeAdministrationHref,
} from "@/features/administration/administration-href";
import { CustomerSearch } from "@/features/administration/customer-search";
import {
  AdministrationFilterField,
  AdministrationFilterForm,
  AdministrationFilterSelect,
} from "@/features/administration/filter-controls";
import { AdministrationFilterActions } from "@/features/administration/filter-forms";
import { m } from "@/features/administration/i18n";
import { Button } from "@/shared/components/ui/button";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import {
  getInvoiceDeliveryProgressLabel,
  getInvoicePaymentStatusLabel,
} from "./invoice-display";
import { type InvoiceListQuery, invoiceListQuery } from "./invoice-list-query";

const decodeInvoiceNumber = Schema.decodeUnknownOption(
  AdministrationInvoiceNumberSearch
);

/**
 * Finds invoices by part of their number, which the list's address keeps, or
 * by a customer, whose match lists that customer's invoices.
 */
export function InvoiceSearch({ query }: { readonly query: InvoiceListQuery }) {
  const router = useRouter();
  const locale = useRouteLocale();
  return (
    <CustomerSearch
      direct={{
        open: async (text) => {
          const number = decodeInvoiceNumber(text);
          if (Option.isNone(number)) return "not_found";
          router.push(
            localizeAdministrationHref(
              invoiceListQuery.searchHref(query, { number: number.value }),
              locale
            )
          );
          return "opened";
        },
        label: m.accountingInvoiceSearchLabel({}, { locale }),
        placeholder: m.accountingInvoiceSearchPlaceholder({}, { locale }),
        submitLabel: m.accountingInvoiceSearchSubmit({}, { locale }),
        emptyMessage: m.accountingInvoiceListFilteredEmpty({}, { locale }),
      }}
      renderCustomerAction={({ id: customerId }, closeResults) => (
        <Button asChild size="sm" variant="secondary" wrap>
          <Link
            href={invoiceListQuery.searchHref(query, { customerId })}
            onClick={closeResults}
          >
            {m.accountingInvoiceSearchShowInvoices({}, { locale })}
          </Link>
        </Button>
      )}
      variant="toolbar"
    />
  );
}

/** Filters the invoice list by payment and delivery, keeping its search. */
export function InvoiceFilterForm({
  query,
}: {
  readonly query: InvoiceListQuery;
}) {
  const locale = useRouteLocale();
  const values = invoiceListQuery.formValues(query);
  const form = useForm({
    defaultValues: values,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: standardSchemaResolver(invoiceListQuery.formSchema),
    values,
  });
  const kept = {
    number: query.number,
    customerId: query.customerId,
    reservationId: query.reservationId,
    passId: query.passId,
    sort: query.sort,
    direction: query.direction,
  };
  const all = (
    <option value="">
      {m.administrationFilterOperationAll({}, { locale })}
    </option>
  );

  return (
    <AdministrationFilterForm
      action={administrationHref("/[locale]/admin/invoices")}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        const nativeForm = event.currentTarget;
        void form.handleSubmit(() => nativeForm.submit())(event);
      }}
      variant="standalone"
    >
      {Object.entries(kept).map(
        ([name, value]) =>
          value !== undefined && (
            <input key={name} name={name} type="hidden" value={value} />
          )
      )}
      <AdministrationFilterField
        className="w-full sm:w-44"
        htmlFor="invoice-payment"
        label={m.accountingInvoiceColumnPayment({}, { locale })}
      >
        <AdministrationFilterSelect
          {...form.register("payment")}
          defaultValue={values.payment}
          id="invoice-payment"
        >
          {all}
          {AdministrationInvoicePaymentStatus.literals.map((status) => (
            <option key={status} value={status}>
              {getInvoicePaymentStatusLabel(status, locale)}
            </option>
          ))}
        </AdministrationFilterSelect>
      </AdministrationFilterField>
      <AdministrationFilterField
        className="w-full sm:w-44"
        htmlFor="invoice-delivery"
        label={m.accountingInvoiceColumnDelivery({}, { locale })}
      >
        <AdministrationFilterSelect
          {...form.register("delivery")}
          defaultValue={values.delivery}
          id="invoice-delivery"
        >
          {all}
          {AdministrationInvoiceDeliveryProgress.literals.map((progress) => (
            <option key={progress} value={progress}>
              {getInvoiceDeliveryProgressLabel(progress, locale)}
            </option>
          ))}
        </AdministrationFilterSelect>
      </AdministrationFilterField>
      <AdministrationFilterActions
        clearHref={invoiceListQuery.href({
          ...query,
          payment: undefined,
          delivery: undefined,
        })}
        filtered={Boolean(query.payment || query.delivery)}
      />
    </AdministrationFilterForm>
  );
}
