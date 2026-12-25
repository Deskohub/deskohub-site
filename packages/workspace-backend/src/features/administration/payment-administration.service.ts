import {
  type NetworkError,
  NexiCorrelationIdSchema,
  type NexiOperation,
  type NexiOperationId,
  type NexiOrder,
  type NexiOrderId,
  NexiOrderIdSchema,
  NexiService,
} from "@deskohub/nexi";
import { getAdministrationOrderPaymentStatusLabel } from "@deskohub/workspace-domain/features/administration/payment-presentation";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  type PaymentAttemptState,
  type PaymentAttemptUnpaidOutcome,
  type PaymentRefundState,
  passPurchases,
  paymentAttempts,
} from "../../db/schema";

const defaultMaxRecords = 50;
const maximumRecords = 100;

const paymentAttemptStateLabels = {
  created: "Started",
  pending: "Pending",
  paid: "Paid",
  failed: "Unsuccessful",
  cancelled: "Unsuccessful",
  expired: "Unsuccessful",
} satisfies Record<PaymentAttemptState, string>;

/** The local payment attempt that opened a Nexi order. */
type AdministrationOrderPayment = {
  readonly paymentAttemptId: PaymentAttemptId;
  readonly state: PaymentAttemptState;
  readonly refundState: PaymentRefundState;
  /** The hold cleanup gave up on the payment after the local payment window. */
  readonly abandoned?: boolean;
  readonly failureCode: string | null;
  readonly amount: Money;
  /** What the payment owes back once a refund is required; null without one. */
  readonly refundTarget: Money | null;
  /** Total Nexi reports as refunded; set only when `refundState` is `refunded`. */
  readonly refundedAmount: Money | null;
  readonly refundedAt: string | null;
  readonly attemptCreatedAt: string;
  readonly providerOrderCreatedAt: string | null;
  readonly providerOrderCreatedAtEstimated: boolean;
  readonly updatedAt: string;
};

type AdministrationOrderLink = AdministrationOrderPayment & {
  readonly reservationId: WorkspaceReservationId;
  readonly stateLabel: string;
};

type AdministrationPassOrderLink = AdministrationOrderPayment & {
  /** The pass the order bought; a pass has the ID of its purchase order. */
  readonly passId: OrderId;
  /** The status the administration website shows, in English. */
  readonly statusLabel: string;
};

/** What an order paid for: a reservation, a pass, or nothing Workspace knows. */
type AdministrationOrderLinks = {
  readonly link: AdministrationOrderLink | null;
  /** Kept apart from `link`, whose reservation released `dhw` versions require. */
  readonly passLink: AdministrationPassOrderLink | null;
};

export type AdministrationOrder = AdministrationOrderLinks & {
  readonly orderId: NexiOrderId;
  readonly provider: NexiOrder | null;
  readonly providerAvailable: boolean;
  readonly providerStatus:
    | "available"
    | "not_found"
    | "not_returned"
    | "unavailable";
};

export type AdministrationOperation = NexiOperation & {
  readonly linkedReservationId: WorkspaceReservationId | null;
  readonly linkedPassId: OrderId | null;
};

type AdministrationOrderListInput = {
  readonly fromTime?: string;
  readonly toTime?: string;
  readonly maxRecords?: number;
};

type AdministrationOperationListInput = AdministrationOrderListInput & {
  readonly channel?: string;
  readonly operationType?: string;
};

type AdministrationOrderList = {
  readonly items: readonly AdministrationOrder[];
  readonly providerAvailable: boolean;
  readonly truncated: boolean;
};

type AdministrationOperationList = {
  readonly items: readonly AdministrationOperation[];
  readonly providerAvailable: boolean;
  readonly truncated: boolean;
};

type LocalOrderRow = {
  readonly paymentAttemptId: PaymentAttemptId;
  readonly providerOrderId: NexiOrderId;
  readonly reservationId: WorkspaceReservationId | null;
  readonly passId: OrderId | null;
  readonly state: PaymentAttemptState;
  readonly refundState: PaymentRefundState;
  readonly refundTargetValue: number | null;
  readonly refundedAmountValue: number | null;
  readonly refundedAt: Temporal.Instant | null;
  readonly failureCode: string | null;
  readonly unpaidOutcome: PaymentAttemptUnpaidOutcome | null;
  readonly amountValue: number;
  readonly amountExponent: number;
  readonly currency: string;
  readonly attemptCreatedAt: Temporal.Instant;
  readonly providerOrderCreatedAt: Temporal.Instant | null;
  readonly providerSessionAttached: boolean;
  readonly updatedAt: Temporal.Instant;
};

type ProviderOrderLookup =
  | { readonly kind: "available"; readonly provider: NexiOrder }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable" };

type ProviderOperationLookup =
  | { readonly kind: "available"; readonly operation: NexiOperation }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable" };

const noOrderLinks: AdministrationOrderLinks = { link: null, passLink: null };

const toOrderPayment = (row: LocalOrderRow): AdministrationOrderPayment => {
  const providerOrderCreatedAt =
    row.providerOrderCreatedAt ??
    (row.providerSessionAttached ? row.attemptCreatedAt : null);
  return {
    paymentAttemptId: row.paymentAttemptId,
    state: row.state,
    refundState: row.refundState,
    abandoned: row.unpaidOutcome === "abandoned",
    failureCode: row.failureCode,
    amount: {
      value: row.amountValue,
      exponent: row.amountExponent,
      currency: row.currency,
    },
    refundTarget:
      row.refundState === "not_required"
        ? null
        : {
            value: row.refundTargetValue ?? row.amountValue,
            exponent: row.amountExponent,
            currency: row.currency,
          },
    refundedAmount:
      row.refundedAmountValue === null
        ? null
        : {
            value: row.refundedAmountValue,
            exponent: row.amountExponent,
            currency: row.currency,
          },
    refundedAt: row.refundedAt?.toString() ?? null,
    attemptCreatedAt: row.attemptCreatedAt.toString(),
    providerOrderCreatedAt: providerOrderCreatedAt?.toString() ?? null,
    providerOrderCreatedAtEstimated:
      row.providerOrderCreatedAt === null && row.providerSessionAttached,
    updatedAt: row.updatedAt.toString(),
  };
};

const toOrderLinks = (row: LocalOrderRow): AdministrationOrderLinks => {
  const payment = toOrderPayment(row);
  if (row.reservationId) {
    return {
      link: {
        ...payment,
        reservationId: row.reservationId,
        stateLabel:
          row.unpaidOutcome === "abandoned"
            ? "Abandoned"
            : paymentAttemptStateLabels[row.state],
      },
      passLink: null,
    };
  }
  if (row.passId) {
    return {
      link: null,
      passLink: {
        ...payment,
        passId: row.passId,
        statusLabel: getAdministrationOrderPaymentStatusLabel(payment, "en-US"),
      },
    };
  }
  return noOrderLinks;
};

const localOrderSelection = {
  paymentAttemptId: paymentAttempts.id,
  providerOrderId: paymentAttempts.providerOrderId,
  reservationId: paymentAttempts.workspaceReservationId,
  passId: passPurchases.id,
  state: paymentAttempts.state,
  refundState: paymentAttempts.refundState,
  refundTargetValue: paymentAttempts.refundTargetValue,
  refundedAmountValue: paymentAttempts.refundedAmountValue,
  refundedAt: paymentAttempts.refundedAt,
  failureCode: paymentAttempts.failureCode,
  unpaidOutcome: paymentAttempts.unpaidOutcome,
  amountValue: paymentAttempts.amountValue,
  amountExponent: paymentAttempts.amountExponent,
  currency: paymentAttempts.currency,
  attemptCreatedAt: paymentAttempts.createdAt,
  providerOrderCreatedAt: paymentAttempts.providerOrderCreatedAt,
  providerSessionAttached: sql<boolean>`${paymentAttempts.providerRedirectUrl} is not null`,
  updatedAt: paymentAttempts.updatedAt,
} as const;

const normalizeMaximumRecords = (value?: number) =>
  Math.min(maximumRecords, Math.max(1, value ?? defaultMaxRecords));

const toLocalOrderRows = (
  rows: readonly (Omit<LocalOrderRow, "providerOrderId"> & {
    readonly providerOrderId: string | null;
  })[]
): readonly LocalOrderRow[] =>
  rows.flatMap((row) =>
    row.providerOrderId
      ? [
          {
            ...row,
            providerOrderId: NexiOrderIdSchema.make(row.providerOrderId),
          },
        ]
      : []
  );

/** When the order last moved: its latest Nexi operation, else when its Nexi order or local attempt began. */
const getOrderActivityTime = (order: AdministrationOrder) => {
  const payment = order.link ?? order.passLink;
  return (
    order.provider?.lastOperationTime ??
    payment?.providerOrderCreatedAt ??
    payment?.attemptCreatedAt ??
    ""
  );
};

/** The reservation or pass whose local attempt opened the operation's Nexi order, if any. */
const getLinkedRecordIds = (
  links: ReadonlyMap<NexiOrderId, AdministrationOrderLinks>,
  orderId: NexiOrderId | undefined
) => {
  const { link, passLink } =
    (orderId ? links.get(orderId) : undefined) ?? noOrderLinks;
  return {
    linkedReservationId: link?.reservationId ?? null,
    linkedPassId: passLink?.passId ?? null,
  };
};

export interface IPaymentAdministrationService {
  readonly listOrders: (
    input: AdministrationOrderListInput
  ) => Effect.Effect<AdministrationOrderList, EffectDrizzleQueryError>;
  readonly loadOrder: (
    orderId: NexiOrderId
  ) => Effect.Effect<AdministrationOrder, EffectDrizzleQueryError>;
  readonly listOperations: (
    input: AdministrationOperationListInput
  ) => Effect.Effect<AdministrationOperationList, EffectDrizzleQueryError>;
  readonly loadOperation: (operationId: NexiOperationId) => Effect.Effect<
    {
      readonly operationId: NexiOperationId;
      readonly operation: NexiOperation | null;
      readonly providerAvailable: boolean;
      readonly providerStatus: "available" | "not_found" | "unavailable";
      readonly linkedReservationId: WorkspaceReservationId | null;
      readonly linkedPassId: OrderId | null;
    },
    EffectDrizzleQueryError
  >;
  readonly loadReservationOrders: (
    reservationId: WorkspaceReservationId
  ) => Effect.Effect<readonly AdministrationOrder[], EffectDrizzleQueryError>;
}

export class PaymentAdministrationService extends Context.Service<
  PaymentAdministrationService,
  IPaymentAdministrationService
>()("@deskohub-workspace/administration/PaymentAdministrationService") {
  static fromNexi = (
    loadNexi: Effect.Effect<NexiService["Service"], NetworkError>
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const { db } = yield* WorkspaceDatabase;

        const selectLocalOrders = () =>
          db
            .select(localOrderSelection)
            .from(paymentAttempts)
            .leftJoin(
              passPurchases,
              eq(passPurchases.id, paymentAttempts.orderId)
            );

        const loadLocalOrderRows = (input: AdministrationOrderListInput) => {
          const orderCreatedAt = sql<Temporal.Instant>`coalesce(${paymentAttempts.providerOrderCreatedAt}, ${paymentAttempts.createdAt})`;
          const conditions: (SQL | undefined)[] = [
            eq(paymentAttempts.provider, "nexi"),
            isNotNull(paymentAttempts.providerOrderId),
            or(
              isNotNull(paymentAttempts.workspaceReservationId),
              isNotNull(passPurchases.id)
            ),
          ];
          if (input.fromTime) {
            conditions.push(
              gte(orderCreatedAt, Temporal.Instant.from(input.fromTime))
            );
          }
          if (input.toTime) {
            conditions.push(
              lt(orderCreatedAt, Temporal.Instant.from(input.toTime))
            );
          }
          return selectLocalOrders()
            .where(and(...conditions))
            .orderBy(desc(orderCreatedAt))
            .limit(normalizeMaximumRecords(input.maxRecords));
        };

        const loadLinksByOrderIds = Effect.fn(
          "PaymentAdministrationService.loadLinksByOrderIds"
        )(function* (orderIds: readonly NexiOrderId[]) {
          if (orderIds.length === 0) {
            return new Map<NexiOrderId, AdministrationOrderLinks>();
          }
          const rows = toLocalOrderRows(
            yield* selectLocalOrders().where(
              and(
                eq(paymentAttempts.provider, "nexi"),
                inArray(paymentAttempts.providerOrderId, [...orderIds])
              )
            )
          );
          return new Map(
            rows.map((row) => [row.providerOrderId, toOrderLinks(row)] as const)
          );
        });

        const getProviderOrder = (
          orderId: NexiOrderId
        ): Effect.Effect<ProviderOrderLookup> =>
          loadNexi
            .pipe(
              Effect.flatMap((nexi) =>
                nexi.getOrder({
                  correlationId: NexiCorrelationIdSchema.make(
                    crypto.randomUUID()
                  ),
                  orderId,
                })
              )
            )
            .pipe(
              Effect.map(
                (provider): ProviderOrderLookup => ({
                  kind: "available" as const,
                  provider,
                })
              ),
              Effect.catchTag("ExternalAPIError", (cause) => {
                if (cause.statusCode === 404) {
                  return Effect.succeed<ProviderOrderLookup>({
                    kind: "not_found",
                  });
                }
                return Effect.logWarning("Nexi order details unavailable", {
                  cause,
                  orderId,
                }).pipe(
                  Effect.as<ProviderOrderLookup>({ kind: "unavailable" })
                );
              }),
              Effect.catch((cause) =>
                Effect.logWarning("Nexi order details unavailable", {
                  cause,
                  orderId,
                }).pipe(Effect.as<ProviderOrderLookup>({ kind: "unavailable" }))
              )
            );

        const listOrders = Effect.fn("PaymentAdministrationService.listOrders")(
          function* (input: AdministrationOrderListInput) {
            const maxRecords = normalizeMaximumRecords(input.maxRecords);
            const [localRows, providerResult] = yield* Effect.all(
              [
                loadLocalOrderRows({ ...input, maxRecords }),
                loadNexi
                  .pipe(
                    Effect.flatMap((nexi) =>
                      nexi.listOrders({
                        correlationId: NexiCorrelationIdSchema.make(
                          crypto.randomUUID()
                        ),
                        fromTime: input.fromTime,
                        toTime: input.toTime,
                        maxRecords,
                      })
                    )
                  )
                  .pipe(
                    Effect.map((items) => ({
                      kind: "available" as const,
                      items,
                    })),
                    Effect.catch((cause) =>
                      Effect.logWarning("Nexi order list unavailable", {
                        cause,
                      }).pipe(Effect.as({ kind: "unavailable" as const }))
                    )
                  ),
              ],
              { concurrency: 2 }
            );
            const localOrders = toLocalOrderRows(localRows);
            const providerItems =
              providerResult.kind === "available" ? providerResult.items : [];
            const localOrderIds = new Set(
              localOrders.map(({ providerOrderId }) => providerOrderId)
            );
            const links = yield* loadLinksByOrderIds(
              providerItems.flatMap((provider) =>
                localOrderIds.has(provider.orderId) ? [] : [provider.orderId]
              )
            );
            for (const row of localOrders) {
              links.set(row.providerOrderId, toOrderLinks(row));
            }
            const orders = new Map<NexiOrderId, AdministrationOrder>();
            for (const provider of providerItems) {
              orders.set(provider.orderId, {
                orderId: provider.orderId,
                provider,
                providerAvailable: true,
                providerStatus: "available",
                ...(links.get(provider.orderId) ?? noOrderLinks),
              });
            }
            for (const row of localOrders) {
              if (!orders.has(row.providerOrderId)) {
                orders.set(row.providerOrderId, {
                  orderId: row.providerOrderId,
                  provider: null,
                  providerAvailable: providerResult.kind === "available",
                  providerStatus:
                    providerResult.kind === "available"
                      ? "not_returned"
                      : "unavailable",
                  ...toOrderLinks(row),
                });
              }
            }
            const items = [...orders.values()].toSorted((left, right) =>
              getOrderActivityTime(right).localeCompare(
                getOrderActivityTime(left)
              )
            );
            return {
              items,
              providerAvailable: providerResult.kind === "available",
              truncated:
                providerItems.length >= maxRecords ||
                localOrders.length >= maxRecords,
            };
          }
        );

        const loadOrder = Effect.fn("PaymentAdministrationService.loadOrder")(
          function* (orderId: NexiOrderId) {
            const [localRows, providerResult] = yield* Effect.all(
              [
                selectLocalOrders()
                  .where(
                    and(
                      eq(paymentAttempts.provider, "nexi"),
                      eq(paymentAttempts.providerOrderId, orderId)
                    )
                  )
                  .limit(1),
                getProviderOrder(orderId),
              ],
              { concurrency: 2 }
            );
            const local = toLocalOrderRows(localRows)[0];
            return {
              orderId,
              provider:
                providerResult.kind === "available"
                  ? providerResult.provider
                  : null,
              providerAvailable: providerResult.kind === "available",
              providerStatus: providerResult.kind,
              ...(local ? toOrderLinks(local) : noOrderLinks),
            };
          }
        );

        const listOperations = Effect.fn(
          "PaymentAdministrationService.listOperations"
        )(function* (input: AdministrationOperationListInput) {
          const maxRecords = normalizeMaximumRecords(input.maxRecords);
          const providerResult = yield* loadNexi
            .pipe(
              Effect.flatMap((nexi) =>
                nexi.listOperations({
                  correlationId: NexiCorrelationIdSchema.make(
                    crypto.randomUUID()
                  ),
                  fromTime: input.fromTime,
                  toTime: input.toTime,
                  maxRecords,
                  channel: input.channel,
                  operationType: input.operationType,
                })
              )
            )
            .pipe(
              Effect.map((items) => ({ kind: "available" as const, items })),
              Effect.catch((cause) =>
                Effect.logWarning("Nexi operation list unavailable", {
                  cause,
                }).pipe(Effect.as({ kind: "unavailable" as const }))
              )
            );
          if (providerResult.kind === "unavailable") {
            return {
              items: [],
              providerAvailable: false,
              truncated: false,
            };
          }
          const links = yield* loadLinksByOrderIds(
            providerResult.items.flatMap(({ orderId }) =>
              orderId ? [orderId] : []
            )
          );
          return {
            items: providerResult.items.map((operation) => ({
              ...operation,
              ...getLinkedRecordIds(links, operation.orderId),
            })),
            providerAvailable: true,
            truncated: providerResult.items.length >= maxRecords,
          };
        });

        const getProviderOperation = (
          operationId: NexiOperationId
        ): Effect.Effect<ProviderOperationLookup> =>
          loadNexi
            .pipe(
              Effect.flatMap((nexi) =>
                nexi.getOperation({
                  correlationId: NexiCorrelationIdSchema.make(
                    crypto.randomUUID()
                  ),
                  operationId,
                })
              )
            )
            .pipe(
              Effect.map(
                (operation): ProviderOperationLookup => ({
                  kind: "available",
                  operation,
                })
              ),
              Effect.catchTag("ExternalAPIError", (cause) => {
                if (cause.statusCode === 404) {
                  return Effect.succeed<ProviderOperationLookup>({
                    kind: "not_found",
                  });
                }
                return Effect.logWarning("Nexi operation details unavailable", {
                  cause,
                  operationId,
                }).pipe(
                  Effect.as<ProviderOperationLookup>({ kind: "unavailable" })
                );
              }),
              Effect.catch((cause) =>
                Effect.logWarning("Nexi operation details unavailable", {
                  cause,
                  operationId,
                }).pipe(
                  Effect.as<ProviderOperationLookup>({ kind: "unavailable" })
                )
              )
            );

        const loadOperation = Effect.fn(
          "PaymentAdministrationService.loadOperation"
        )(function* (operationId: NexiOperationId) {
          const result = yield* getProviderOperation(operationId);
          const operation =
            result.kind === "available" ? result.operation : null;
          const linkedOrderId = operation?.orderId;
          const links = yield* loadLinksByOrderIds(
            linkedOrderId ? [linkedOrderId] : []
          );
          return {
            operationId,
            operation,
            providerAvailable: result.kind === "available",
            providerStatus: result.kind,
            ...getLinkedRecordIds(links, linkedOrderId),
          };
        });

        const loadReservationOrders = Effect.fn(
          "PaymentAdministrationService.loadReservationOrders"
        )(function* (reservationId: WorkspaceReservationId) {
          const localRows = toLocalOrderRows(
            yield* selectLocalOrders()
              .where(
                and(
                  eq(paymentAttempts.provider, "nexi"),
                  eq(paymentAttempts.workspaceReservationId, reservationId),
                  isNotNull(paymentAttempts.providerOrderId)
                )
              )
              .orderBy(paymentAttempts.createdAt)
          );
          return yield* Effect.all(
            localRows.map((row) =>
              getProviderOrder(row.providerOrderId).pipe(
                Effect.map(
                  (providerResult): AdministrationOrder => ({
                    orderId: row.providerOrderId,
                    provider:
                      providerResult.kind === "available"
                        ? providerResult.provider
                        : null,
                    providerAvailable: providerResult.kind === "available",
                    providerStatus: providerResult.kind,
                    ...toOrderLinks(row),
                  })
                )
              )
            ),
            { concurrency: 4 }
          );
        });

        return {
          listOrders,
          loadOrder,
          listOperations,
          loadOperation,
          loadReservationOrders,
        };
      })
    );
  static Default = Layer.unwrap(
    Effect.map(NexiService, (nexi) => this.fromNexi(Effect.succeed(nexi)))
  );
}
