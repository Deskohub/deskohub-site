import {
  AdministrationDotyposCustomerId,
  AdministrationInvoiceDeliveryProgress,
  AdministrationInvoiceNumberSearch,
  AdministrationInvoicePaymentStatus,
  AdministrationInvoiceSort,
  AdministrationPassId,
  AdministrationReservationSortDirection,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Schema, SchemaTransformation } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import {
  defineAdministrationListQuery,
  getFilterFormSchema,
  optionalFilterField,
  optionalListParam,
} from "@/features/administration/list-query";

const invoiceListParams = defineAdministrationListQuery({
  path: administrationHref("/[locale]/admin/invoices"),
  params: Schema.Struct({
    number: optionalListParam(AdministrationInvoiceNumberSearch),
    customerId: optionalListParam(AdministrationDotyposCustomerId),
    reservationId: optionalListParam(AdministrationWorkspaceReservationId),
    passId: optionalListParam(AdministrationPassId),
    payment: optionalListParam(AdministrationInvoicePaymentStatus),
    delivery: optionalListParam(AdministrationInvoiceDeliveryProgress),
    sort: optionalListParam(AdministrationInvoiceSort),
    direction: optionalListParam(AdministrationReservationSortDirection),
    page: optionalListParam(
      Schema.String.check(Schema.isPattern(/^\d+$/)).pipe(
        Schema.decodeTo(
          Schema.Number.check(Schema.isGreaterThanOrEqualTo(1)),
          SchemaTransformation.transform({ decode: Number, encode: String })
        )
      )
    ),
  }),
  repeatedParams: "absent",
  normalize: (params) => params,
});

/** The search, filters, order and page of the operator's invoice list. */
export type InvoiceListQuery = ReturnType<typeof invoiceListParams.parse>;

/** The one record whose invoices a list shows. */
export type InvoiceRecordFilter =
  | { readonly customerId: NonNullable<InvoiceListQuery["customerId"]> }
  | { readonly reservationId: NonNullable<InvoiceListQuery["reservationId"]> }
  | { readonly passId: NonNullable<InvoiceListQuery["passId"]> };

const invoiceFilterFormSchema = getFilterFormSchema(
  Schema.Struct({
    payment: optionalFilterField(AdministrationInvoicePaymentStatus),
    delivery: optionalFilterField(AdministrationInvoiceDeliveryProgress),
  })
);

/** Whether the query searches or filters the list. */
export const isInvoiceListFiltered = ({
  direction: _direction,
  page: _page,
  sort: _sort,
  ...filters
}: InvoiceListQuery) =>
  Object.values(filters).some((value) => value !== undefined);

/**
 * The invoice list's URL query. Without an order or page the service shows
 * its own default, so the query leaves them out, as it does a param the URL
 * repeats. A customer is only ever named by ID: names and email addresses go
 * through the customer search instead.
 */
export const invoiceListQuery = {
  ...invoiceListParams,
  formSchema: invoiceFilterFormSchema,
  formValues: ({
    delivery,
    payment,
  }: InvoiceListQuery): StandardSchemaV1.InferInput<
    typeof invoiceFilterFormSchema
  > => ({ delivery: delivery ?? "", payment: payment ?? "" }),
  /** The list showing another search, with the same filters and order. */
  searchHref: (
    {
      customerId: _customerId,
      number: _number,
      passId: _passId,
      reservationId: _reservationId,
      ...kept
    }: InvoiceListQuery,
    search: Pick<InvoiceListQuery, "customerId" | "number">
  ) => invoiceListParams.href({ ...kept, ...search }),
};
