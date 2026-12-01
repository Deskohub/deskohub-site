import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { Effect, Match, Option, Schema } from "effect";
import { fulfillmentStates, paymentStates } from "@/db/schema";
import {
  CheckoutStatusService,
  type CheckoutStatusViewModel,
} from "@/features/checkout/backend/checkout/checkout-status.service";
import { checkoutStatusKinds } from "@/features/checkout/checkout-status-kind";
import type { Locale } from "@/features/i18n";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import {
  coworkStaySchema,
  getBookedCoworkStay,
} from "@/features/reservation/cowork-stay";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { workspaceReservationKindSchema } from "@/features/reservation/reservation-kind";
import { reservationStatusPath } from "@/features/reservation/routes";
import { getWorkspaceRuntimeCallbackOrigin } from "@/shared/backend/config/workspace-url.config";
import {
  agentToolLocaleField,
  defineSignedInAgentTool,
  getAgentToolLocale,
} from "./agent-tool";
import { agentToolMoneySchema, toAgentToolMoney } from "./agent-tool-money";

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
      "created: held, not paid yet. pending: payment in progress. paid_*: paid and being confirmed. fulfilled: confirmed. payment_failed, cancelled, expired: not booked. reservation_cancelled: the reservation was cancelled independently of its payment status. late_payment_*: a payment after the hold expired is being checked or refunded.",
  }),
  payment_status: Schema.Literals(paymentStates),
  fulfillment_status: Schema.Literals(fulfillmentStates),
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
    "Reports the status of one of the signed-in customer's own orders, such as confirmed, cancelled, or expired, with its time and price. It never returns door codes or contact details; the customer finds those on the status page.",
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
        getWorkspaceRuntimeCallbackOrigin.pipe(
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
