import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  CheckoutQueuePublication,
  CheckoutStatusUnavailable,
  type PaymentAnalytics,
  type RefreshReservationStatusRequest,
} from "@deskohub/workspace-rpc";
import { Context, Effect, Layer, Schema } from "effect";
import { Cookies } from "effect/http";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { ReservationCheckoutStatus } from "./backend/checkout/reservation-checkout-status.service";
import { LatePaymentVerificationService } from "./backend/payment/late-payment-verification.service";
import { ProviderPaymentFinalizationService } from "./backend/payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "./backend/repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "./backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "./backend/repositories/qr-payment.repository";
import { paymentFinalizationRuntime } from "./checkout-payment-runtime";
import {
  reservationPaymentAccount,
  reservationPaymentAuthorization,
} from "./reopen-payment-page-rpc";
import { paymentAnalytics } from "./reservation-payment-rpc";

const inventory = AdvisoryAvailabilityInventory.Provider.pipe(
  Layer.provide(
    GoogleCalendarWorkspaceLimitationsService.Default.pipe(
      Layer.provide(
        Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
      )
    )
  )
);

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
    }) => authorize(input).pipe(Effect.orElseSucceed(() => false)),
  }))
);

type StatusServices<E, R> = (
  input: typeof RefreshReservationStatusRequest.Type,
  analytics: (typeof PaymentAnalytics.Type)[],
  publications: QueuePublication[]
) => Layer.Layer<
  ReservationCheckoutStatus | ReservationStatusAuthorization,
  E,
  R
>;

const runtime = (
  input: typeof RefreshReservationStatusRequest.Type,
  analytics: (typeof PaymentAnalytics.Type)[],
  publications: QueuePublication[]
) =>
  Layer.unwrap(
    Effect.map(
      paymentFinalizationRuntime({
        provider: input.provider,
        analytics: paymentAnalytics(analytics),
        publications,
      }),
      (payments) =>
        ReservationCheckoutStatus.withVerificationTimeout(
          payments.timeout
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              ProviderPaymentFinalizationService.Default,
              LatePaymentVerificationService.Default,
              ReservationRecords.Provider,
              inventory,
              ReservationInvitees.OverDatabaseAndKeys.pipe(
                Layer.provide(ReservationInviteeEmailKeys.OverSealedStateKeys)
              ),
              Layer.succeed(SeatingMapReleaseGate, {
                isOpen: Effect.succeed(input.release.seatingMap),
                decision: Effect.succeed(input.release.seatingMap),
              })
            )
          ),
          Layer.provideMerge(payments.layer),
          Layer.provideMerge(statusAuthorization),
          Layer.provideMerge(
            Layer.mergeAll(
              LatePaymentRecoveryRepository.Default,
              PaymentAttemptRepository.Default,
              PaymentLifecycleRepository.Default.pipe(
                Layer.provide(
                  AccountingDocumentSnapshots.Default.pipe(
                    Layer.provide(AccountingSnapshotKeyService.Default)
                  )
                )
              ),
              QrPaymentRepository.Default,
              WorkspaceReservationRepository.Default
            )
          ),
          Layer.provideMerge(reservationPaymentAccount),
          Layer.provideMerge(SealedStateKeys.Default),
          Layer.provideMerge(ContainerDotypos)
        )
    )
  );

const checkoutStatusJson = Schema.fromJsonString(checkoutStatusSnapshotSchema);
const jsonObject = Schema.fromJsonString(Schema.JsonObject);

/** JSON serialization omits undefined optional properties before RPC validation. */
const encodeStatus = (status: typeof checkoutStatusSnapshotSchema.Type) =>
  Schema.encodeEffect(checkoutStatusJson)(status).pipe(
    Effect.flatMap(Schema.decodeEffect(jsonObject))
  );

/** The collected queue messages in their wire form, for the caller to publish. */
const encodePublications = (publications: readonly QueuePublication[]) =>
  Schema.decodeUnknownEffect(Schema.Array(CheckoutQueuePublication))(
    publications
  );

/**
 * The status of an order the caller may see: its customer session or its
 * status capability cookie. Refreshing it can finalize a payment; a failed
 * refresh answers the local status. Paid fulfillment, Fio poll wakes and
 * late-payment recoveries come back as publications for Vercel to publish.
 */
export const makeRefreshReservationStatusRpc = <E, R>(
  services: StatusServices<E, R>
) =>
  Effect.fnUntraced(function* (
    input: typeof RefreshReservationStatusRequest.Type
  ) {
    const { cookie } = yield* Caller;
    const orderId = workspaceReservationIdSchema.make(input.orderId);
    const accessCookie = Cookies.parseHeader(cookie ?? "")[
      getReservationAccessCookieName(orderId)
    ];
    const analytics: (typeof PaymentAnalytics.Type)[] = [];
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
            publications: [],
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
          analytics,
          publications: yield* encodePublications(publications),
        };
      }).pipe(
        Effect.provide(services(input, analytics, publications)),
        Effect.tapError((cause) =>
          Effect.logError("Checkout status refresh unavailable", { cause })
        ),
        Effect.mapError(() => new CheckoutStatusUnavailable())
      )
    );
  });

export const refreshReservationStatusRpc =
  makeRefreshReservationStatusRpc(runtime);
