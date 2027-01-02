import type { CheckoutStatusSnapshot } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { Context, type Duration, Effect, Layer, Option } from "effect";
import { ReviewSandbox } from "../../../review-accounts/backend/review-sandbox.service";
import {
  type CheckoutStatusViewModel,
  withBookedSelections,
} from "../../checkout-status-view-model";
import {
  type ICheckoutStatusService as IReservationCheckoutStatus,
  ReservationCheckoutStatus,
} from "./reservation-checkout-status.service";

export type { CheckoutStatusViewModel } from "../../checkout-status-view-model";
export type {
  CheckoutCoworkStatusSummary,
  CheckoutMeetingRoomStatusSummary,
  CheckoutOfficeStatusSummary,
  CheckoutStatusReturnOutcome,
} from "./reservation-checkout-status.service";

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
  /** The status page's view of the reservation statuses and review sandbox. */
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
  );

  /** {@link Default} over reservation statuses whose provider reads time out after `timeout`. */
  static withVerificationTimeout = (timeout: Duration.Duration) =>
    this.Default.pipe(
      Layer.provide(ReservationCheckoutStatus.withVerificationTimeout(timeout))
    );
}
