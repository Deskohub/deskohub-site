import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import {
  agentToolMoneySchema,
  toAgentToolMoney,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import {
  checkoutStatusKinds,
  hasPendingCardDecline,
} from "@deskohub/workspace-domain/features/checkout/checkout-status-kind";
import {
  coworkStaySchema,
  getBookedCoworkStay,
} from "@deskohub/workspace-domain/features/reservation/cowork-stay";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { workspaceReservationKindSchema } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { reservationStatusPath } from "@deskohub/workspace-domain/features/reservation/routes";
import { Effect, Match, Option, Schema } from "effect";
import { fulfillmentStates, paymentStates } from "../../db/schema";
import { workspaceCallbackOriginConfig } from "../../shared/deployment/workspace-url.config";
import {
  CheckoutStatusService,
  type CheckoutStatusViewModel,
} from "../checkout/backend/checkout/checkout-status.service";
import { ReservationAuthorizationService } from "../reservation/backend/reservation-authorization.service";
import {
  agentToolLocaleField,
  defineSignedInAgentTool,
  getAgentToolLocale,
} from "./agent-tool";

const inputSchema = Schema.Struct({
  order_id: workspaceReservationIdSchema.annotate({
    description:
      "The order ID from list_my_reservations, or from a start_reservation result that has one.",
  }),
  locale: agentToolLocaleField,
});

const outputSchema = Schema.Struct({
  order_id: Schema.String,
  family: workspaceReservationKindSchema,
  status: Schema.Literals(
    checkoutStatusKinds.filter((kind) => kind !== "not_found")
  ).annotate({
    description:
      "created: held, not paid yet. pending: payment in progress. payment_pending_delayed: the payment is still unconfirmed and may yet confirm the reservation, so don't start another one meanwhile. paid_*: paid and being confirmed. fulfilled: confirmed, also while new access details are sent after a change (see fulfillment_status). payment_failed, cancelled, expired: not booked. reservation_cancelled: the reservation was cancelled independently of its payment status, or a later change to the booking released it; it can't be paid any more. late_payment_*: a payment that arrived after the hold expired or was replaced is being checked or will be refunded; it does not pay for a newer reservation.",
  }),
  payment_status: Schema.Literals(paymentStates),
  fulfillment_status: Schema.Literals(fulfillmentStates).annotate({
    description:
      "Delivery of the latest access details. When status is fulfilled: fulfilled means delivered, failed means the new details could not be delivered or are overdue, and any other value means they are on their way.",
  }),
  card_declined: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "A card attempt was declined. The order is still pending. Direct the customer to status_url to check the order and avoid a duplicate payment.",
    })
  ),
  starts_at: Schema.optionalKey(
    Schema.String.annotate({ description: "Start, as an ISO 8601 instant." })
  ),
  ends_at: Schema.optionalKey(
    Schema.String.annotate({ description: "End, as an ISO 8601 instant." })
  ),
  stay: Schema.optionalKey(
    coworkStaySchema.annotate({
      description:
        "Cowork only: overnight for an Open Space or Reserved Desk held from noon on the arrival date to noon the next date (Prague time), otherwise day.",
    })
  ),
  setup_starts_at: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Meeting room booked with early setup only: when the customer may arrive to set up, before starts_at, as an ISO 8601 instant.",
    })
  ),
  total: Schema.optionalKey(agentToolMoneySchema),
  status_url: Schema.String.annotate({
    description:
      "The order's status page on the website, where the signed-in customer sees the full details.",
  }),
});

type ReservationStatusResult = typeof outputSchema.Type;

export const getReservationStatusTool = defineSignedInAgentTool({
  name: "get_reservation_status",
  title: "Check a Deskohub Workspace reservation",
  description:
    "Reports the status of one of the signed-in customer's own orders, such as confirmed, cancelled, or expired, with its time and price. It never returns door codes or contact details; the customer finds those on the status page. The door code shows there from 00:00 Prague time on the day the reservation's access starts.",
  scope: "reservations:read",
  readOnly: true,
  unavailableCode: "reservations_unavailable",
  input: inputSchema,
  output: outputSchema,
  run: Effect.fn("agentTools.getReservationStatus")((input) =>
    Effect.succeed({ orderId: input.order_id }).pipe(
      Effect.let("locale", () => getAgentToolLocale(input)),
      Effect.tap(({ orderId, locale }) => ensureOwnOrder({ orderId, locale })),
      Effect.bind("status", ({ orderId }) =>
        CheckoutStatusService.pipe(
          Effect.flatMap((statuses) =>
            // The tool never returns contact details, so it skips their
            // uncached Dotypos read.
            statuses.getStatus({
              orderId,
              returnOutcome: "unknown",
              includeSupportContact: false,
            })
          ),
          Effect.mapError(
            AgentToolError.unavailable("reservations_unavailable")
          )
        )
      ),
      Effect.bind("origin", () =>
        workspaceCallbackOriginConfig.pipe(
          Effect.mapError(
            AgentToolError.unavailable("reservations_unavailable")
          )
        )
      ),
      Effect.flatMap(toReservationStatusResult)
    )
  ),
});

/**
 * Only the order's author or its customer may see it; any other order is
 * refused exactly like one that doesn't exist.
 */
const ensureOwnOrder = (input: {
  readonly orderId: WorkspaceReservationId;
  readonly locale: Locale;
}) =>
  ReservationAuthorizationService.pipe(
    Effect.flatMap((authorization) =>
      authorization.isAuthorized({ ...input, permission: "view-status" })
    ),
    Effect.filterOrFail(
      (authorized) => authorized,
      () => AgentToolError.refused("reservation_not_found")()
    ),
    Effect.asVoid,
    Effect.provide(ReservationAuthorizationService.Default)
  );

const toReservationStatusResult = ({
  orderId,
  status,
  origin,
}: {
  readonly orderId: WorkspaceReservationId;
  readonly status: CheckoutStatusViewModel;
  readonly origin: URL;
}): Effect.Effect<ReservationStatusResult, AgentToolError> =>
  Match.value(status).pipe(
    Match.when({ status: "not_found" }, () =>
      Effect.fail(AgentToolError.refused("reservation_not_found")())
    ),
    Match.orElse((reservation) =>
      Effect.succeed({
        order_id: orderId,
        family: reservation.kind,
        status: reservation.status,
        payment_status: reservation.paymentStatus,
        fulfillment_status: reservation.fulfillmentStatus,
        ...(hasPendingCardDecline(reservation) && {
          card_declined: true as const,
        }),
        ...Option.match(Option.fromNullishOr(reservation.summary), {
          onNone: () => ({}),
          onSome: (summary) => ({
            starts_at: summary.reservedFrom.toString(),
            ends_at: summary.reservedUntil.toString(),
            ...("entryTier" in summary && {
              stay: getBookedCoworkStay({
                tier: summary.entryTier,
                interval: {
                  startsAt: summary.reservedFrom,
                  endsAt: summary.reservedUntil,
                },
              }),
            }),
            ...("setupFrom" in summary &&
              summary.setupFrom && {
                setup_starts_at: summary.setupFrom.toString(),
              }),
            total: toAgentToolMoney(summary.price),
          }),
        }),
        status_url: new URL(
          `${reservationStatusPath}/${encodeURIComponent(orderId)}`,
          origin
        ).toString(),
      })
    )
  );
