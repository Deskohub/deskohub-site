import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  CheckoutStatusUnavailable,
  type RefreshReservationStatusRequest,
} from "@deskohub/workspace-rpc";
import { Context, Effect, Layer, Schema } from "effect";
import {
  answerFailure,
  logUnavailableFailure,
} from "../../shared/answer-unavailable";
import { publishPaymentPublications } from "../../shared/backend/queue/collected-queue-publisher";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { callerAccessCookie } from "../reservation/backend/caller-access-cookie";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import {
  paymentAnalytics,
  type RecordedPaymentAnalytics,
  sendPaymentAnalytics,
} from "./backend/analytics/captured-payment-analytics";
import { ReservationCheckoutStatus } from "./backend/checkout/reservation-checkout-status.service";
import { websitePaymentChannel } from "./checkout-payment-runtime";
import { paymentStatusServices } from "./payment-status-runtime";
import {
  reservationPaymentAccount,
  reservationPaymentAuthorization,
} from "./reopen-payment-page-rpc";

/** Whether the caller may see an order's status; a failed read denies it. */
export class ReservationStatusAuthorization extends Context.Service<
  ReservationStatusAuthorization,
  {
    readonly authorize: (input: {
      readonly orderId: typeof workspaceReservationIdSchema.Type;
      readonly accessCookie: string | undefined;
    }) => Effect.Effect<boolean>;
  }
>()("@deskohub-workspace/checkout/ReservationStatusAuthorization") {}

/** The order's customer session, or its status capability cookie. */
const statusAuthorization = Layer.effect(
  ReservationStatusAuthorization,
  Effect.map(reservationPaymentAuthorization, (authorize) => ({
    authorize: (input: {
      readonly orderId: typeof workspaceReservationIdSchema.Type;
      readonly accessCookie: string | undefined;
    }) =>
      authorize(input).pipe(
        Effect.catch((error) =>
          Effect.as(logUnavailableFailure("not_found", error), false)
        )
      ),
  }))
);

/** The seating map release for the caller, decided once per refresh. */
const seatingMap = Layer.unwrap(
  Effect.map(
    decideReleaseForCaller(
      SeatingMapReleaseGate.isOpen.pipe(
        Effect.provide(SeatingMapReleaseGate.Live)
      )
    ),
    SeatingMapReleaseGate.fromDecision
  )
);

type StatusServices<E, R> = (
  input: typeof RefreshReservationStatusRequest.Type,
  analytics: RecordedPaymentAnalytics[],
  publications: QueuePublication[]
) => Layer.Layer<
  ReservationCheckoutStatus | ReservationStatusAuthorization,
  E,
  R
>;

const runtime = (
  input: typeof RefreshReservationStatusRequest.Type,
  analytics: RecordedPaymentAnalytics[],
  publications: QueuePublication[]
) =>
  Layer.unwrap(
    Effect.map(
      paymentStatusServices({
        channel: websitePaymentChannel({
          provider: input.provider,
          analytics: paymentAnalytics(analytics),
          publications,
        }),
        seatingMap,
      }),
      ({ timeout, layer }) =>
        Layer.merge(
          ReservationCheckoutStatus.withVerificationTimeout(timeout),
          statusAuthorization.pipe(Layer.provide(reservationPaymentAccount))
        ).pipe(Layer.provide(layer))
    )
  );

const checkoutStatusJson = Schema.fromJsonString(checkoutStatusSnapshotSchema);
const jsonObject = Schema.fromJsonString(Schema.JsonObject);

/** JSON serialization omits undefined optional properties before RPC validation. */
export const encodeStatus = (
  status: typeof checkoutStatusSnapshotSchema.Type
) =>
  Schema.encodeEffect(checkoutStatusJson)(status).pipe(
    Effect.flatMap(Schema.decodeEffect(jsonObject))
  );

/**
 * The status of an order the caller may see: its customer session or its
 * status capability cookie. Refreshing it can finalize a payment; a failed
 * refresh answers the local status. Paid fulfillment, Fio poll wakes and
 * late-payment recoveries are published once the refresh has finished, to
 * the `QueuePublisher` the handler runs with. Its payment analytics are sent
 * here too, so a reply the website never receives loses none.
 */
export const makeRefreshReservationStatusRpc = <E, R>(
  services: StatusServices<E, R>
) =>
  Effect.fnUntraced(function* (
    input: typeof RefreshReservationStatusRequest.Type
  ) {
    const orderId = workspaceReservationIdSchema.make(input.orderId);
    const accessCookie = yield* callerAccessCookie(orderId);
    const analytics: RecordedPaymentAnalytics[] = [];
    const publications: QueuePublication[] = [];
    const lookup = {
      orderId,
      returnOutcome: input.returnOutcome,
      ...(input.includeSupportContact !== undefined && {
        includeSupportContact: input.includeSupportContact,
      }),
    };
    return yield* collectCacheInvalidation(
      Effect.gen(function* () {
        const authorization = yield* ReservationStatusAuthorization;
        const authorized = yield* authorization.authorize({
          orderId,
          accessCookie,
        });
        if (!authorized) {
          return {
            authorized,
            status: yield* encodeStatus({
              orderId,
              returnOutcome: input.returnOutcome,
              status: "not_found",
            }),
            analytics: [],
          };
        }
        const statuses = yield* ReservationCheckoutStatus;
        const status = yield* statuses
          .refreshStatus(lookup)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Checkout status page refresh failed; reading local status",
                { cause, orderId, returnOutcome: input.returnOutcome }
              ).pipe(Effect.andThen(statuses.getStatus(lookup)))
            )
          );
        return {
          authorized,
          status: yield* encodeStatus(status),
          analytics: [],
        };
      }).pipe(
        Effect.provide(services(input, analytics, publications)),
        Effect.tap(() => publishPaymentPublications(publications)),
        answerFailure(() => new CheckoutStatusUnavailable()),
        sendPaymentAnalytics(analytics)
      )
    );
  });

export const refreshReservationStatusRpc =
  makeRefreshReservationStatusRpc(runtime);
