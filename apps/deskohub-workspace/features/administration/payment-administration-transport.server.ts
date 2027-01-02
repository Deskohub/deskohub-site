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
import { orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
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

const optionalPassId = (id: string | null | undefined) =>
  id ? orderIdSchema.make(id) : null;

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

export const orderFromWire = (
  order: typeof StaffOrder.Type
): AdministrationOrder => ({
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
  // A backend that predates pass orders leaves the field out.
  passLink: order.passLink
    ? {
        ...order.passLink,
        paymentAttemptId: paymentAttemptIdSchema.make(
          order.passLink.paymentAttemptId
        ),
        passId: orderIdSchema.make(order.passLink.passId),
      }
    : null,
});

const operationFromWire = (
  operation: typeof StaffOperation.Type
): AdministrationOperation => ({
  ...nexiOperationFromWire(operation),
  linkedReservationId: optionalReservationId(operation.linkedReservationId),
  linkedPassId: optionalPassId(operation.linkedPassId),
});

type PaymentListInput = {
  readonly fromTime?: string | undefined;
  readonly toTime?: string | undefined;
  readonly maxRecords?: number | undefined;
};

type OperationListInput = PaymentListInput & {
  readonly channel?: string | undefined;
  readonly operationType?: string | undefined;
};

/** The order window as the wire carries it: an absent bound has no key. */
const orderListRequest = (
  input: PaymentListInput
): typeof StaffOrderListRequest.Type => ({
  ...(input.fromTime !== undefined && { fromTime: input.fromTime }),
  ...(input.toTime !== undefined && { toTime: input.toTime }),
  ...(input.maxRecords !== undefined && { maxRecords: input.maxRecords }),
});

/** The operation window as the wire carries it: an absent filter has no key. */
const operationListRequest = (
  input: OperationListInput
): typeof StaffOperationListRequest.Type => ({
  ...orderListRequest(input),
  ...(input.channel !== undefined && { channel: input.channel }),
  ...(input.operationType !== undefined && {
    operationType: input.operationType,
  }),
});

/** Remote read for one window of Nexi orders with their local payment links. */
export const listPaymentOrdersRemote =
  (input: PaymentListInput) => (client: WorkspaceRpcClient) =>
    client.listStaffOrders(orderListRequest(input)).pipe(
      Effect.map((page) => ({
        ...page,
        items: page.items.map(orderFromWire),
      }))
    );

/** One window of Nexi orders with their local payment links. */
export const listPaymentOrders = (
  locale: SupportedLocale,
  input: PaymentListInput
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.listOrders(input)
    ),
    listPaymentOrdersRemote(input)
  );

/** Remote read for one Nexi order with what Nexi and the local ledger know about it. */
export const loadPaymentOrderRemote =
  (orderId: NexiOrderId) => (client: WorkspaceRpcClient) =>
    client.loadStaffOrder({ orderId }).pipe(Effect.map(orderFromWire));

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
    loadPaymentOrderRemote(orderId)
  );

/** Remote read for one window of Nexi operations, filtered as the caller asked. */
export const listPaymentOperationsRemote =
  (input: OperationListInput) => (client: WorkspaceRpcClient) =>
    client.listStaffOperations(operationListRequest(input)).pipe(
      Effect.map((page) => ({
        ...page,
        items: page.items.map(operationFromWire),
      }))
    );

/** One window of Nexi operations, filtered as the caller asked. */
export const listPaymentOperations = (
  locale: SupportedLocale,
  input: OperationListInput
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(AdministrationService, (administration) =>
      administration.listOperations(input)
    ),
    listPaymentOperationsRemote(input)
  );

/** Remote read for one Nexi operation and the reservation its order belongs to, if any. */
export const loadPaymentOperationRemote =
  (operationId: NexiOperationId) => (client: WorkspaceRpcClient) =>
    client.loadStaffOperation({ operationId }).pipe(
      Effect.map((detail) => ({
        ...detail,
        operationId: NexiOperationIdSchema.make(detail.operationId),
        operation:
          detail.operation === null
            ? null
            : nexiOperationFromWire(detail.operation),
        linkedReservationId: optionalReservationId(detail.linkedReservationId),
        linkedPassId: optionalPassId(detail.linkedPassId),
      }))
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
    loadPaymentOperationRemote(operationId)
  );
