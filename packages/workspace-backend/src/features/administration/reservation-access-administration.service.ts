import {
  reportAnswer,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  isReservationAccessProvisioningStale,
  type ReservationAccessGrant,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Data, Effect, Layer, Match } from "effect";
import { servicePerOperation } from "../../shared/backend/service-per-operation";
import { ReservationFulfillment } from "../checkout/backend/fulfillment/reservation-fulfillment.service";
import {
  type WorkspaceReservationDetailsError,
  WorkspaceReservationService,
} from "../reservation/backend/workspace-reservation.service";
import {
  type ReservationAccessIssuanceError,
  ReservationAccessService,
} from "../reservation-access/backend/reservation-access.service";

type ReservationAccessAdministrationMutation =
  | {
      readonly kind: "retry-failed";
      readonly reservationId: WorkspaceReservationId;
    }
  | {
      readonly kind: "reissue";
      readonly reservationId: WorkspaceReservationId;
    }
  | {
      readonly kind: "confirm-provider-credential-removed";
      readonly providerCredentialRemoved: true;
      readonly reservationId: WorkspaceReservationId;
    };

export class ReservationAccessAdministrationError extends Data.TaggedError(
  "ReservationAccessAdministrationError"
)<{
  readonly reason:
    | "not_found"
    | "invalid_state"
    | "retryable_failure"
    | "recovery_failed";
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface IReservationAccessAdministration {
  readonly mutate: (
    mutation: ReservationAccessAdministrationMutation
  ) => Effect.Effect<
    ReservationAccessGrant,
    ReservationAccessAdministrationError
  >;
  readonly resumeInterruptedMutation: (
    reservationId: WorkspaceReservationId,
    kind?: ReservationAccessAdministrationMutation["kind"]
  ) => Effect.Effect<
    ReservationAccessGrant,
    ReservationAccessAdministrationError
  >;
}

export class ReservationAccessAdministration extends Context.Service<
  ReservationAccessAdministration,
  IReservationAccessAdministration
>()("@deskohub-workspace/administration/ReservationAccessAdministration") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const access = yield* ReservationAccessService;
      const fulfillment = yield* ReservationFulfillment;
      const reservations = yield* WorkspaceReservationService;

      const loadTarget = (reservationId: WorkspaceReservationId) =>
        reservations
          .getAccessTarget(reservationId)
          .pipe(mapAccessTargetFailure);

      const recover = Effect.fn("ReservationAccessAdministration.recover")(
        function* (
          reservationId: WorkspaceReservationId,
          before: ReservationAccessGrant,
          currentTarget?: Effect.Success<ReturnType<typeof loadTarget>>
        ) {
          const target = currentTarget ?? (yield* loadTarget(reservationId));
          yield* access
            .issueForReservation({
              reservationId,
              reservedFrom: target.reservedFrom,
              reservedUntil: target.reservedUntil,
            })
            .pipe(Effect.asVoid, mapIssuanceFailure);
          const fulfilled = yield* fulfillment.retry(reservationId);
          if (fulfilled === "incomplete") {
            yield* Effect.logWarning(
              "Reservation access issued with fulfillment recovery still incomplete",
              { reservationId }
            );
          }

          const recovered = yield* access
            .loadGrant(reservationId)
            .pipe(mapRecoveryFailure);
          if (!recovered) {
            return yield* new ReservationAccessAdministrationError({
              reason: "recovery_failed",
              message: "Recovered reservation access could not be loaded.",
            });
          }
          // Access that was already valid leaves only what fulfillment owed.
          yield* isSameAccess(before, recovered)
            ? reportAnswer(fulfilled, {
                progressed: "changed",
                nothing_owed: "unchanged",
                incomplete: { failed: "ReservationFulfillmentIncomplete" },
              })
            : reportRecovery(recovered);
          return recovered;
        }
      );

      const recoverAfterProviderRemoval = Effect.fn(
        "ReservationAccessAdministration.recoverAfterProviderRemoval"
      )(function* (
        reservationId: WorkspaceReservationId,
        grant: ReservationAccessGrant
      ) {
        const target = yield* loadTarget(reservationId).pipe(
          Effect.catch((cause) =>
            cause.reason === "invalid_state"
              ? Effect.succeed(null)
              : Effect.fail(cause)
          )
        );
        const now = yield* currentInstant;
        if (
          !target ||
          Temporal.Instant.compare(target.reservedUntil, now) <= 0
        ) {
          return yield* access
            .confirmProviderCredentialRemoved(reservationId, "expired")
            .pipe(mapRecoveryFailure, Effect.tap(reportRecovery));
        }
        if (!hasRecordedProviderRemoval(grant)) {
          yield* access
            .confirmProviderCredentialRemoved(reservationId)
            .pipe(mapRecoveryFailure);
        }
        return yield* recover(reservationId, grant, target);
      });

      return ReservationAccessAdministration.of({
        mutate: Effect.fn("ReservationAccessAdministration.mutate")(
          function* (mutation) {
            const grant = yield* access
              .loadGrant(mutation.reservationId)
              .pipe(mapRetryableFailure);
            if (!grant) {
              return yield* new ReservationAccessAdministrationError({
                reason: "not_found",
                message: "The reservation access grant was not found.",
              });
            }

            if (mutation.kind === "reissue") {
              if (grant.state !== "issued") {
                return yield* invalidState(
                  "Only issued access can be refreshed."
                );
              }
              return yield* recover(mutation.reservationId, grant);
            }
            if (grant.state === "issued") return yield* alreadyDone(grant);

            if (
              grant.state === "expired" &&
              mutation.kind === "confirm-provider-credential-removed"
            ) {
              return yield* alreadyDone(grant);
            }

            yield* Match.value(mutation).pipe(
              Match.discriminatorsExhaustive("kind")({
                // A pending grant has no credential either: a restored
                // reservation whose issuance never ran keeps one.
                "retry-failed": () =>
                  grant.state === "failed" || grant.state === "pending"
                    ? Effect.void
                    : invalidState(
                        "Only failed or not yet issued access can be retried."
                      ),
                "confirm-provider-credential-removed": () =>
                  grant.state === "uncertain" ||
                  hasRecordedProviderRemoval(grant) ||
                  isReservationAccessProvisioningStale(grant)
                    ? Effect.void
                    : invalidState(
                        "Only ambiguous access can be reconciled after provider removal."
                      ),
              })
            );

            if (mutation.kind === "confirm-provider-credential-removed") {
              return yield* recoverAfterProviderRemoval(
                mutation.reservationId,
                grant
              );
            }
            return yield* recover(mutation.reservationId, grant);
          }
        ),
        resumeInterruptedMutation: Effect.fn(
          "ReservationAccessAdministration.resumeInterruptedMutation"
        )(function* (reservationId, kind) {
          const grant = yield* access
            .loadGrant(reservationId)
            .pipe(mapRetryableFailure);
          if (!grant) {
            return yield* new ReservationAccessAdministrationError({
              reason: "not_found",
              message: "The reservation access grant was not found.",
            });
          }
          if (grant.state === "issued") {
            return kind === "reissue"
              ? yield* recover(reservationId, grant)
              : yield* alreadyDone(grant);
          }
          if (
            grant.state === "expired" &&
            kind === "confirm-provider-credential-removed"
          )
            return yield* alreadyDone(grant);
          if (grant.state !== "failed" && grant.state !== "pending") {
            return yield* invalidState(
              "Interrupted access recovery requires operator reconciliation."
            );
          }
          if (
            kind === "confirm-provider-credential-removed" &&
            hasRecordedProviderRemoval(grant)
          ) {
            return yield* recoverAfterProviderRemoval(reservationId, grant);
          }
          return yield* recover(reservationId, grant);
        }),
      });
    })
  );

  /**
   * The service whose every operation runs on its own instance of
   * `implementation`, built for that operation over what its run or request
   * already built. An administration API builds its services once per
   * process, so state an instance keeps for its request, such as the consent
   * decisions its fulfillment's analytics read, would otherwise reach every
   * later request.
   */
  static perOperation = (
    implementation: Layer.Layer<ReservationAccessAdministration>
  ) =>
    servicePerOperation(
      this,
      (run) => ({
        mutate: (mutation) => run((instance) => instance.mutate(mutation)),
        resumeInterruptedMutation: (reservationId, kind) =>
          run((instance) =>
            instance.resumeInterruptedMutation(reservationId, kind)
          ),
      }),
      implementation
    );
}

const hasRecordedProviderRemoval = (grant: ReservationAccessGrant) =>
  grant.state === "failed" &&
  grant.failureCode === "provider_credential_removed";

/** The grant already has the state the mutation would give it. */
const alreadyDone = (grant: ReservationAccessGrant) =>
  Effect.as(reportVerdict("unchanged"), grant);

/** Both grants open the door with the same code for the same hours. */
const isSameAccess = (
  before: ReservationAccessGrant,
  after: ReservationAccessGrant
) =>
  before.state === "issued" &&
  after.state === "issued" &&
  before.id === after.id &&
  before.providerCredentialId === after.providerCredentialId &&
  before.accessStartsAt.equals(after.accessStartsAt) &&
  before.accessEndsAt.equals(after.accessEndsAt);

const reportRecovery = ({ state }: ReservationAccessGrant) =>
  reportAnswer(state, {
    issued: "changed",
    expired: "changed",
    pending: "under-way",
    provisioning: "under-way",
    uncertain: { failed: "ReservationAccessUncertain" },
    failed: { failed: "ReservationAccessNotIssued" },
  });

const invalidState = (message: string) =>
  Effect.fail(
    new ReservationAccessAdministrationError({
      reason: "invalid_state",
      message,
    })
  );

const mapRecoveryFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new ReservationAccessAdministrationError({
          reason: "recovery_failed",
          message: "Reservation access recovery failed.",
          cause,
        })
    )
  );

const mapRetryableFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new ReservationAccessAdministrationError({
          reason: "retryable_failure",
          message: "Reservation access recovery is temporarily unavailable.",
          cause,
        })
    )
  );

const mapAccessTargetFailure = <A, R>(
  effect: Effect.Effect<A, WorkspaceReservationDetailsError, R>
) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new ReservationAccessAdministrationError({
          reason:
            cause.errorCode === "reservation_access_unavailable"
              ? "invalid_state"
              : "retryable_failure",
          message:
            cause.errorCode === "reservation_access_unavailable"
              ? cause.message
              : "Reservation access recovery is temporarily unavailable.",
          cause,
        })
    )
  );

const mapIssuanceFailure = <A, R>(
  effect: Effect.Effect<A, ReservationAccessIssuanceError, R>
) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new ReservationAccessAdministrationError({
          reason:
            cause.outcome === "rejected" ? "invalid_state" : "recovery_failed",
          message: cause.message,
          cause,
        })
    )
  );
