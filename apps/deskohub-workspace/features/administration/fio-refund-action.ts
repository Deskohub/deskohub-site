"use server";

import { type Effect, Layer, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { administrationHref } from "./administration-href";
import {
  FioRefundUnavailable,
  recordFioManualRefundFromBackend,
  recordFioManualRefund as recordRefundWhereTransportPlaces,
} from "./fio-settlement-transport.server";
import { m } from "./i18n";

type RefundReceipt = Effect.Success<
  ReturnType<typeof recordRefundWhereTransportPlaces>
>;

const recordRefund = defineAdministrationAction(
  {
    operation: "administration.record-fio-manual-refund",
    change: (input) =>
      administrationRpcChange("AdminPayments.recordFioManualRefund", input),
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({ settlementId: Schema.String.check(Schema.isUUID()) }),
      { parseOptions: { errors: "all", onExcessProperty: "error" } }
    ),
    logInput: false,
    failureCopy: {
      timeout: m.administrationActionTimedOut,
      unexpected: m.administrationActionFailedUnexpectedly,
    },
    capabilities: Layer.empty,
    installed: ({ settlementId }, _context, client) =>
      recordFioManualRefundFromBackend(client, settlementId),
    fallback: m.administrationFioRefundFailed,
    publicFailure: (failure, locale) =>
      failure instanceof FioRefundUnavailable
        ? m.administrationFioRefundUnavailable({}, { locale })
        : undefined,
    revalidates: (_, { orderId }: RefundReceipt) => [
      administrationHref("/[locale]/admin"),
      administrationHref("/[locale]/admin/orders"),
      // A transfer that belongs to no order has no page of its own.
      ...(orderId === null
        ? []
        : [
            administrationHref("/[locale]/admin/orders/[orderId]", { orderId }),
            administrationHref("/[locale]/admin/reservations/[reservationId]", {
              reservationId: orderId,
            }),
          ]),
    ],
  },
  ({ settlementId }, { locale }) =>
    recordRefundWhereTransportPlaces(locale, settlementId)
);

export const recordFioManualRefund: typeof recordRefund = async (
  ...args: Parameters<typeof recordRefund>
) => await recordRefund(...args);
