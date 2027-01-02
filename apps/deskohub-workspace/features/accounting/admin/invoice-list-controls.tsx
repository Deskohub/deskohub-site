"use client";

import {
  AdministrationInvoiceDeliveryProgress,
  AdministrationInvoiceNumberSearch,
  AdministrationInvoicePaymentStatus,
} from "@deskohub/workspace-admin-api";
import { Option, Schema } from "effect";
import { AdministrationLink as Link } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import { CustomerSearch } from "@/features/administration/customer-search";
import {
  AdministrationFilterField,
  AdministrationFilterForm,
  AdministrationFilterSelect,
} from "@/features/administration/filter-controls";
import { AdministrationFilterActions } from "@/features/administration/filter-forms";
import { m } from "@/features/administration/i18n";
import { useListNavigation } from "@/features/administration/list-loading";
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
  const openList = useListNavigation();
  const locale = useRouteLocale();
  return (
    <CustomerSearch
      direct={{
        accepts: (text) => Option.isSome(decodeInvoiceNumber(text)),
        open: async (text) => {
          const number = decodeInvoiceNumber(text);
          if (Option.isNone(number)) return "not_found";
          openList(
            invoiceListQuery.searchHref(query, { number: number.value })
          );
          return "opened";
        },
        label: m.accountingInvoiceSearchLabel({}, { locale }),
        placeholder: m.accountingInvoiceSearchPlaceholder({}, { locale }),
        submitLabel: m.accountingInvoiceSearchSubmit({}, { locale }),
        emptyMessage: m.accountingInvoiceListFilteredEmpty({}, { locale }),
      }}
      renderCustomerAction={({ id: customerId }, closeResults) => {
        const href = invoiceListQuery.searchHref(query, { customerId });
        return (
          <Button asChild size="sm" variant="secondary" wrap>
            <Link
              href={href}
              onNavigate={(event) => {
                event.preventDefault();
                closeResults();
                openList(href);
              }}
            >
              {m.accountingInvoiceSearchShowInvoices({}, { locale })}
            </Link>
          </Button>
        );
      }}
      variant="toolbar"
    />
  );
}

/**
 * Filters the invoice list by payment and delivery, keeping its search. The
 * browser submits it by itself and holds the choices, so one made before the
 * page runs stays and applies. The form starts over when the query changes,
 * and the browser restores no older choice after Back.
 */
export function InvoiceFilterForm({
  query,
}: {
  readonly query: InvoiceListQuery;
}) {
  const locale = useRouteLocale();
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
      autoComplete="off"
      key={invoiceListQuery.href(query)}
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
          defaultValue={query.payment}
          id="invoice-payment"
          name="payment"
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
          defaultValue={query.delivery}
          id="invoice-delivery"
          name="delivery"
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
