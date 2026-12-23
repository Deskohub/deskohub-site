"use client";

import { useMemo } from "react";
import type { Locale } from "@/features/i18n";
import { passHref } from "@/features/passes/admin/pass-presentation";
import { StatusBadge } from "@/shared/components/ui/status-badge";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { AdministrationLink as Link } from "./admin-link";
import {
  type AdministrationHref,
  administrationHref,
} from "./administration-href";
import {
  AdministrationDataTable,
  type AdministrationDataTableColumn,
} from "./data-table";
import { EmptyState } from "./empty-state";
import { m } from "./i18n";
import type {
  AdministrationOperation,
  AdministrationOrder,
} from "./payment-administration.service";
import {
  formatOrderMoney,
  formatProviderDateTime,
  formatProviderMoney,
  getOrderPayment,
  PaymentAttemptStatusBadge,
  ProviderStatusBadge,
} from "./payment-components";
import {
  getAdministrationOrderPaymentStatusLabel,
  getProviderValueLabel,
} from "./payment-presentation";

const getReconciliationLabel = (order: AdministrationOrder, locale: Locale) =>
  ({
    available: m.administrationOrderReconciliationProviderOnly,
    not_found: m.administrationOrderReconciliationNotFound,
    not_returned: m.administrationOrderReconciliationNotReturned,
    unavailable: m.administrationOrderReconciliationUnavailable,
  })[order.providerStatus]({}, { locale });

/**
 * When the order last moved: Nexi's last operation, else when the Nexi order
 * or the local attempt was created. Nothing when none of them is set.
 */
const getOrderActivityTime = (order: AdministrationOrder) => {
  const payment = getOrderPayment(order);
  const times = [
    order.provider?.lastOperationTime,
    payment?.providerOrderCreatedAt,
    payment?.attemptCreatedAt,
  ];
  if (!times.some(Boolean)) return undefined;
  return times.find((time) => time !== undefined && time !== null) ?? "";
};

/** The order's sortable amount: Nexi's reported amount, else the local attempt's. */
const getOrderAmountSortValue = (order: AdministrationOrder) =>
  order.provider?.amount
    ? Number(order.provider.amount)
    : getOrderPayment(order)?.amount.value;

/** A stable row id, even for an operation Nexi reported without an id. */
export const getOperationRowId = (
  operation: AdministrationOperation,
  index: number
) =>
  operation.operationId ??
  `${operation.orderId ?? "unknown"}-${operation.operationTime ?? "unknown"}-${index}`;

/** Links the reservation or pass the payment was for. */
function LinkedRecord({
  locale,
  notLinkedLabel,
  passId,
  reservationId,
  reservationLabel,
}: {
  readonly locale: Locale;
  readonly notLinkedLabel: string;
  readonly passId: AdministrationOperation["linkedPassId"] | undefined;
  readonly reservationId: string | null | undefined;
  readonly reservationLabel: string;
}) {
  const link = (href: AdministrationHref, label: string) => (
    <Link className="font-medium hover:underline" href={href}>
      {label}
    </Link>
  );
  if (reservationId) {
    return link(
      administrationHref("/[locale]/admin/reservations/[reservationId]", {
        reservationId,
      }),
      reservationLabel
    );
  }
  if (passId) {
    return link(
      passHref(passId),
      m.administrationPaymentViewPass({}, { locale })
    );
  }
  return <span className="text-sm text-navy-blue/65">{notLinkedLabel}</span>;
}

function OrderReference({
  locale,
  order,
}: {
  readonly locale: Locale;
  readonly order: AdministrationOrder;
}) {
  const activityTime = getOrderActivityTime(order);
  return (
    <>
      <Link
        className="font-mono text-xs font-semibold underline decoration-navy-blue/20 underline-offset-4 hover:decoration-navy-blue"
        href={administrationHref("/[locale]/admin/orders/[orderId]", {
          orderId: order.orderId,
        })}
      >
        {order.orderId}
      </Link>
      {activityTime !== undefined && (
        <p className="mt-1 text-xs text-navy-blue/65">
          {formatProviderDateTime(activityTime, locale)}
        </p>
      )}
    </>
  );
}

function OperationReference({
  locale,
  operation,
}: {
  readonly locale: Locale;
  readonly operation: AdministrationOperation;
}) {
  return (
    <>
      {operation.operationId ? (
        <Link
          className="font-mono text-xs font-semibold underline decoration-navy-blue/20 underline-offset-4 hover:decoration-navy-blue"
          href={administrationHref("/[locale]/admin/operations/[operationId]", {
            operationId: operation.operationId,
          })}
        >
          {operation.operationId}
        </Link>
      ) : (
        <span className="text-sm text-navy-blue/65">
          {m.administrationOperationNotReported({}, { locale })}
        </span>
      )}
      {operation.operationTime && (
        <p className="mt-1 text-xs text-navy-blue/65">
          {formatProviderDateTime(operation.operationTime, locale)}
        </p>
      )}
    </>
  );
}

export function OrderTable({
  orders,
}: {
  readonly orders: readonly AdministrationOrder[];
}) {
  const locale = useRouteLocale();
  const columns = useMemo<AdministrationDataTableColumn<AdministrationOrder>[]>(
    () => [
      {
        accessorKey: "orderId",
        header: m.administrationOrderColumnOrder({}, { locale }),
        cell: ({ row }) => (
          <OrderReference locale={locale} order={row.original} />
        ),
      },
      {
        accessorFn: getOrderAmountSortValue,
        id: "amount",
        header: m.administrationOrderColumnAmount({}, { locale }),
        cell: ({ row }) => formatOrderMoney(row.original, locale),
        meta: { cellClassName: "font-medium" },
      },
      {
        accessorFn: (order) => order.provider?.lastOperationType,
        id: "lastOperation",
        header: m.administrationOrderColumnLastOperation({}, { locale }),
        cell: ({ row }) =>
          row.original.provider?.lastOperationType ? (
            <span className="font-medium">
              {getProviderValueLabel(
                row.original.provider.lastOperationType,
                locale
              )}
            </span>
          ) : (
            <span className="text-sm text-navy-blue/65">
              {m.administrationOrderNoOperationReported({}, { locale })}
            </span>
          ),
      },
      {
        accessorFn: (order) =>
          order.link?.reservationId ?? order.passLink?.passId,
        id: "reservation",
        header: m.administrationOrderColumnReservation({}, { locale }),
        cell: ({ row }) => (
          <LinkedRecord
            locale={locale}
            notLinkedLabel={m.administrationOrderReservationNotLinked(
              {},
              { locale }
            )}
            passId={row.original.passLink?.passId}
            reservationId={row.original.link?.reservationId}
            reservationLabel={m.administrationOrderViewReservation(
              {},
              { locale }
            )}
          />
        ),
      },
      {
        accessorFn: (order) => {
          const payment = getOrderPayment(order);
          return order.provider && payment
            ? getAdministrationOrderPaymentStatusLabel(payment, locale)
            : getReconciliationLabel(order, locale);
        },
        id: "reconciliation",
        header: m.administrationOrderColumnReconciliation({}, { locale }),
        cell: ({ getValue, row }) => {
          const payment = getOrderPayment(row.original);
          return row.original.provider && payment ? (
            <PaymentAttemptStatusBadge locale={locale} payment={payment} />
          ) : (
            <StatusBadge tone="neutral">{getValue<string>()}</StatusBadge>
          );
        },
      },
    ],
    [locale]
  );

  if (orders.length === 0) {
    return (
      <EmptyState message={m.administrationOrderTableEmpty({}, { locale })} />
    );
  }

  return (
    <AdministrationDataTable
      ariaLabel={m.administrationOrderTableLabel({}, { locale })}
      columns={columns}
      data={orders}
      getRowId={(order) => order.orderId}
      tableClassName="min-w-[780px]"
    />
  );
}

export function OperationTable({
  operations,
}: {
  readonly operations: readonly AdministrationOperation[];
}) {
  const locale = useRouteLocale();
  const columns = useMemo<
    AdministrationDataTableColumn<AdministrationOperation>[]
  >(
    () => [
      {
        accessorFn: (operation) => operation.operationId,
        id: "operation",
        header: m.administrationOperationColumnOperation({}, { locale }),
        cell: ({ row }) => (
          <OperationReference locale={locale} operation={row.original} />
        ),
      },
      {
        accessorKey: "orderId",
        header: m.administrationOperationColumnOrder({}, { locale }),
        cell: ({ row }) =>
          row.original.orderId ? (
            <Link
              className="font-mono text-xs hover:underline"
              href={administrationHref("/[locale]/admin/orders/[orderId]", {
                orderId: row.original.orderId,
              })}
            >
              {row.original.orderId}
            </Link>
          ) : (
            <span className="text-sm text-navy-blue/65">
              {m.administrationOperationNotReported({}, { locale })}
            </span>
          ),
      },
      {
        accessorKey: "operationType",
        header: m.administrationOperationColumnType({}, { locale }),
        cell: ({ row }) =>
          row.original.operationType
            ? getProviderValueLabel(row.original.operationType, locale)
            : m.administrationOperationNotReported({}, { locale }),
        meta: { cellClassName: "font-medium" },
      },
      {
        accessorKey: "operationResult",
        header: m.administrationOperationColumnResult({}, { locale }),
        cell: ({ row }) =>
          row.original.operationResult ? (
            <ProviderStatusBadge
              locale={locale}
              value={row.original.operationResult}
            />
          ) : (
            <span className="text-sm text-navy-blue/65">
              {m.administrationOperationNotReported({}, { locale })}
            </span>
          ),
      },
      {
        accessorKey: "channel",
        header: m.administrationOperationColumnOrigin({}, { locale }),
        cell: ({ row }) =>
          row.original.channel
            ? getProviderValueLabel(row.original.channel, locale)
            : m.administrationOperationNotReported({}, { locale }),
      },
      {
        accessorFn: (operation) =>
          operation.amount ? Number(operation.amount) : undefined,
        id: "amount",
        header: m.administrationOperationColumnAmount({}, { locale }),
        cell: ({ row }) =>
          formatProviderMoney(
            row.original.amount,
            row.original.currency,
            locale
          ),
        meta: { cellClassName: "font-medium" },
      },
      {
        accessorFn: (operation) =>
          operation.linkedReservationId ?? operation.linkedPassId,
        id: "linkedReservationId",
        header: m.administrationOperationColumnReservation({}, { locale }),
        cell: ({ row }) => (
          <LinkedRecord
            locale={locale}
            notLinkedLabel={m.administrationOperationReservationNotLinked(
              {},
              { locale }
            )}
            passId={row.original.linkedPassId}
            reservationId={row.original.linkedReservationId}
            reservationLabel={m.administrationOperationViewReservation(
              {},
              { locale }
            )}
          />
        ),
      },
    ],
    [locale]
  );

  if (operations.length === 0) {
    return (
      <EmptyState
        message={m.administrationOperationTableEmpty({}, { locale })}
      />
    );
  }

  return (
    <AdministrationDataTable
      ariaLabel={m.administrationOperationTableLabel({}, { locale })}
      columns={columns}
      data={operations}
      getRowId={getOperationRowId}
      tableClassName="min-w-[880px]"
    />
  );
}
