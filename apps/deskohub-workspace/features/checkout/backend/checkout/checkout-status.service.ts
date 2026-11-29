import {
  type ICheckoutStatusService as IReservationCheckoutStatus,
  ReservationCheckoutStatus,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/reservation-checkout-status.service";
import type {
  bookedSelectionSourceSchema,
  CheckoutStatusSnapshot,
} from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { Context, Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import {
  getStoredRebookingSelection,
  type RebookingSelection,
} from "@/features/reservation/backend/booking-selection";
import { ReservationRecords } from "@/features/reservation/backend/reservation-records";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { getBookedSelection } from "@/features/reservation/booked-selection";
import type { ReservationSelection } from "@/features/reservation/selection-path";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { ReviewSandbox } from "@/features/review-accounts";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { LatePaymentVerificationService } from "../payment/late-payment-verification.service";
import { paymentVerificationRequestTimeout } from "../payment/payment-providers";
import { ProviderPaymentFinalizationService } from "../payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { livePaymentPageProviderStatus } from "./payment-page-provider-status";

export type {
  CheckoutCoworkStatusSummary,
  CheckoutMeetingRoomStatusSummary,
  CheckoutOfficeStatusSummary,
  CheckoutStatusReturnOutcome,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/reservation-checkout-status.service";

type BookedSelectionSource = typeof bookedSelectionSourceSchema.Type;

type WithBookedSelections<Status> = Status extends {
  readonly status: "not_found";
}
  ? Status
  : Omit<Status, "retrySelectionSource" | "bookedSelectionSource"> & {
      /** The booked selection a retry status reopens on the reservation page. */
      readonly retrySelection?: ReservationSelection;
      /**
       * What booking the order's reservation again sends, read from the same
       * stored details and Dotypos reservation as the summary.
       */
      readonly bookedSelection?: RebookingSelection;
      /**
       * Marks a review account's sample or simulated hold, which nothing was
       * reserved or charged for and which has no access code.
       */
      readonly reviewSandbox?: true;
    };

/** An order's checkout status as its pages show it, with reservation links. */
export type CheckoutStatusViewModel =
  WithBookedSelections<CheckoutStatusSnapshot>;

type CheckoutStatusLookup = Parameters<
  IReservationCheckoutStatus["getStatus"]
>[0];

type CheckoutStatusError = Effect.Error<
  ReturnType<IReservationCheckoutStatus["getStatus"]>
>;

export interface ICheckoutStatusService {
  readonly getStatus: (
    input: CheckoutStatusLookup
  ) => Effect.Effect<CheckoutStatusViewModel, CheckoutStatusError>;
  readonly refreshStatus: (
    input: CheckoutStatusLookup
  ) => Effect.Effect<CheckoutStatusViewModel, CheckoutStatusError>;
}

const toBookedSelectionInput = (source: BookedSelectionSource) => ({
  details: source.details,
  booked: { seats: Option.fromNullishOr(source.seats) },
  timing: {
    reservedFrom: source.reservedFrom,
    reservedUntil: source.reservedUntil,
  },
});

/** Adds the reservation-page links a status's booked selections open. */
const withBookedSelections = (
  status: CheckoutStatusSnapshot
): CheckoutStatusViewModel => {
  if (status.status === "not_found") return status;
  const { retrySelectionSource, bookedSelectionSource, ...view } = status;
  const retrySelection =
    retrySelectionSource &&
    getBookedSelection(toBookedSelectionInput(retrySelectionSource));
  const bookedSelection =
    bookedSelectionSource &&
    getStoredRebookingSelection(toBookedSelectionInput(bookedSelectionSource));
  return {
    ...view,
    ...(retrySelection && { retrySelection }),
    ...(bookedSelection && { bookedSelection }),
  };
};

/**
 * The status of a review account's sandbox order, which has no reservation
 * row, when the backend found none for `input`.
 */
export const withReviewSandboxStatus = (
  reviewSandbox: ReviewSandbox["Service"],
  input: CheckoutStatusLookup,
  status: CheckoutStatusSnapshot
) =>
  status.status === "not_found"
    ? reviewSandbox
        .status(input)
        .pipe(
          Effect.map(Option.getOrElse((): CheckoutStatusViewModel => status))
        )
    : Effect.succeed(withBookedSelections(status));

export class CheckoutStatusService extends Context.Service<
  CheckoutStatusService,
  ICheckoutStatusService
>()("@deskohub-workspace/checkout/CheckoutStatusService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const statuses = yield* ReservationCheckoutStatus;
      const reviewSandbox = yield* ReviewSandbox;
      const read =
        (load: IReservationCheckoutStatus["getStatus"]) =>
        (input: CheckoutStatusLookup) =>
          load(input).pipe(
            Effect.flatMap((status) =>
              withReviewSandboxStatus(reviewSandbox, input, status)
            )
          );
      return {
        getStatus: read(statuses.getStatus),
        refreshStatus: read(statuses.refreshStatus),
      } satisfies ICheckoutStatusService;
    })
  ).pipe(
    Layer.provide(
      ReservationCheckoutStatus.withVerificationTimeout(
        paymentVerificationRequestTimeout
      )
    )
  );

  /**
   * The status service wired to read reservation details from `records`:
   * live for the status page, shared snapshots for customers' AI agents.
   */
  static withRecords = <E>(records: Layer.Layer<ReservationRecords, E>) =>
    this.Default.pipe(
      Layer.provide(records),
      Layer.provide(ProviderPaymentFinalizationService.Live),
      Layer.provide(livePaymentPageProviderStatus),
      Layer.provide(LatePaymentVerificationService.Live),
      Layer.provide(LatePaymentRecoveryRepository.Default),
      Layer.provide(PaymentAttemptRepository.Default),
      Layer.provide(QrPaymentRepository.Default),
      Layer.provide(WorkspaceReservationRepository.Default),
      Layer.provide(ReviewSandbox.Default),
      Layer.provide(ReservationInvitees.Default),
      Layer.provide(WorkspaceDatabase.Default),
      Layer.provide(WorkspaceDotyposLayer),
      Layer.provide(SharedAvailabilityInventoryLive),
      Layer.provide(SeatingMapReleaseGate.Live)
    );

  static Live = this.withRecords(ReservationRecords.Live);
}
