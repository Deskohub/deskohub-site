import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type NexiOperation,
  type NexiOperationId,
  NexiOperationIdSchema,
  type NexiOrder,
  type NexiOrderId,
  NexiOrderIdSchema,
} from "@deskohub/nexi";
import type {
  NexiStaffOperation,
  NexiStaffOrder,
  StaffOperation,
  StaffOperationListRequest,
  StaffOrder,
  StaffOrderListRequest,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import { AdministrationService } from "./administration.service";
import type {
  AdministrationOperation,
  AdministrationOrder,
} from "./payment-administration.service";

const optionalOrderId = (id: string | undefined) =>
  id === undefined ? undefined : NexiOrderIdSchema.make(id);

const optionalOperationId = (id: string | undefined) =>
  id === undefined ? undefined : NexiOperationIdSchema.make(id);

const optionalReservationId = (id: string | null) =>
  id === null ? null : workspaceReservationIdSchema.make(id);

const nexiOperationFromWire = (
  operation: typeof NexiStaffOperation.Type
): NexiOperation => ({
  ...operation,
  orderId: optionalOrderId(operation.orderId),
  operationId: optionalOperationId(operation.operationId),
  cancelledOperationId: optionalOperationId(operation.cancelledOperationId),
});

const nexiOrderFromWire = (order: typeof NexiStaffOrder.Type): NexiOrder => ({
  ...order,
  orderId: NexiOrderIdSchema.make(order.orderId),
  operations: order.operations.map(nexiOperationFromWire),
});

const orderFromWire = (order: typeof StaffOrder.Type): AdministrationOrder => ({
  ...order,
  orderId: NexiOrderIdSchema.make(order.orderId),
  provider: order.provider === null ? null : nexiOrderFromWire(order.provider),
  link:
    order.link === null
      ? null
      : {
          ...order.link,
          paymentAttemptId: paymentAttemptIdSchema.make(
            order.link.paymentAttemptId
          ),
          reservationId: workspaceReservationIdSchema.make(
            order.link.reservationId
          ),
        },
});

const operationFromWire = (
  operation: typeof StaffOperation.Type
): AdministrationOperation => ({
  ...nexiOperationFromWire(operation),
  linkedReservationId: optionalReservationId(operation.linkedReservationId),
});

/** One window of Nexi orders with their local payment links. */
export const listPaymentOrders = (
  locale: SupportedLocale,
  input: typeof StaffOrderListRequest.Type
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.listOrders(input)
    ),
    (client) =>
      client.listStaffOrders(input).pipe(
        Effect.map((page) => ({
          ...page,
          items: page.items.map(orderFromWire),
        }))
      )
  );

/** One Nexi order with what Nexi and the local ledger know about it. */
export const loadPaymentOrder = (
  locale: SupportedLocale,
  orderId: NexiOrderId
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.loadOrder(orderId)
    ),
    (client) =>
      client.loadStaffOrder({ orderId }).pipe(Effect.map(orderFromWire))
  );

/** One window of Nexi operations, filtered as the caller asked. */
export const listPaymentOperations = (
  locale: SupportedLocale,
  input: typeof StaffOperationListRequest.Type
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.listOperations(input)
    ),
    (client) =>
      client.listStaffOperations(input).pipe(
        Effect.map((page) => ({
          ...page,
          items: page.items.map(operationFromWire),
        }))
      )
  );

/** One Nexi operation and the reservation its order belongs to, if any. */
export const loadPaymentOperation = (
  locale: SupportedLocale,
  operationId: NexiOperationId
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.loadOperation(operationId)
    ),
    (client) =>
      client.loadStaffOperation({ operationId }).pipe(
        Effect.map((detail) => ({
          ...detail,
          operationId: NexiOperationIdSchema.make(detail.operationId),
          operation:
            detail.operation === null
              ? null
              : nexiOperationFromWire(detail.operation),
          linkedReservationId: optionalReservationId(
            detail.linkedReservationId
          ),
        }))
      )
  );
