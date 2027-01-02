import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  type DotyposWriteFailure,
} from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type {
  CustomerAccountAccessError,
  CustomerAccountId,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { CustomerAgentClientId } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import {
  type CheckoutAttemptId,
  type CheckoutSessionId,
  checkoutSessionIdSchema,
  promoteCheckoutAttemptToSessionId,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OwnBookingChoice } from "@deskohub/workspace-domain/features/checkout/existing-booking";
import {
  type CheckoutDetails,
  checkoutDetailsLogFields,
} from "@deskohub/workspace-domain/features/checkout/schemas/checkout-details";
import {
  carryEarlierBookingRelease,
  type EarlierBookingRelease,
} from "@deskohub/workspace-domain/features/reservation/earlier-booking-release";
import type { NormalizedReservationOrder } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  getReservationHoldExpiresAt,
  reservationHoldTtlMilliseconds,
} from "@deskohub/workspace-domain/features/reservation/reservation-hold-deadline";
import { getReservationDateBounds } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import type { ReservationPurpose } from "@deskohub/workspace-domain/features/reservation/reservation-purpose";
import { getStoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/stored-reservation-details";
import type { ValidReservationPeople } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people";
import {
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Predicate,
  Ref,
  Schedule,
  Schema,
} from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { MissingDotyposId } from "../../../shared/backend/missing-dotypos-id";
import { SealedStateKeys } from "../../../shared/sealed-state-keys.service";
import { CheckoutAnalytics } from "../../checkout/backend/analytics/checkout-analytics.service";
import {
  deriveCheckoutAttemptKeys,
  deriveCheckoutSessionKeys,
  deriveCheckoutSessionLockKey,
} from "../../checkout/backend/checkout/checkout-lookup-keys.server";
import { DotyposHoldRelease } from "../../checkout/backend/holds/dotypos-hold-release.service";
import { ReservationHoldCleanupScheduleService } from "../../checkout/backend/holds/reservation-hold-cleanup-scheduler";
import {
  findUnconfirmedHold,
  isUnconfirmedHoldCreation,
} from "../../checkout/backend/holds/unconfirmed-hold-creation";
import { UnpaidHoldRelease } from "../../checkout/backend/holds/unpaid-hold-release.service";
import {
  createWorkspaceDotyposReservation,
  dotyposReservationLogFields,
  formatWorkspaceReservationNote,
  withWorkspaceReservationCapacity,
} from "../../checkout/backend/reservation/dotypos-reservation.adapter";
import {
  getWorkspaceReservationInterval,
  TableAssignmentUnavailableError,
  WorkspaceTableAssignmentService,
} from "../../checkout/backend/reservation/workspace-table-assignment.service";
import {
  type EntryPackRedemption,
  EntryPackUnavailableError,
} from "../../passes/backend/entry-pack-redemption";
import type { SealedReservationPeople } from "../../reservation-invitees/backend/reservation-invitees.service";
import { OpenSpaceTableMoves } from "../../team-table/backend/open-space-table-moves";
import {
  readDisplacedTeamTableHold,
  type TeamTableBookingCapacity,
  withTeamTableBookingCapacity,
} from "../../team-table/backend/team-table-booking-capacity";
import { TeamTableHoldClaims } from "../../team-table/backend/team-table-hold-claims";
import {
  AgentBookingPaymentInProgressError,
  type AgentSelectionKey,
  type BookingAgent,
  deriveAgentCheckoutAttemptId,
} from "./booking-agent";
import { explainedFailureColumns, holdOutcomeColumns } from "./hold-outcome";
import {
  findBooked,
  findOwnBookings,
  refuseRepeatedBooking,
  toCheckoutAttemptBookedError,
} from "./own-bookings";
import {
  findSupersedableHold,
  isAwaitingPayment,
  isPaidBooking,
} from "./reservation-supersession";
import {
  WorkspaceAvailabilityService,
  WorkspaceTableUnavailableError,
} from "./workspace-availability.service";
import {
  AgentRequestMovedOnError,
  type CreateWorkspaceReservationInput,
  type IWorkspaceReservationRepository,
  reservationLogFields,
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "./workspace-reservation.repository";

/** One checkout attempt's hold request, as a submission books it. */
type ReservationHoldRequest = {
  readonly checkout: {
    readonly sessionId: CheckoutSessionId;
    readonly attemptId: CheckoutAttemptId;
    /**
     * Set by a caller that can ask its customer about a booking they already
     * have. Without it the request books beside the customer's others.
     */
    readonly ownBookingChoice?: OwnBookingChoice | undefined;
  };
  /** The normalized reservation the advertisement priced; attempt keys bind it. */
  readonly reservation: NormalizedReservationOrder;
  readonly entryPack?: EntryPackRedemption;
  readonly teamTableCapacity?: TeamTableBookingCapacity;
  readonly recheckTeamTableAuthority?: Effect.Effect<
    void,
    CustomerAccountAccessError
  >;
  /** Who books, for whom, and how the stored draft is attributed. */
  readonly booking: {
    readonly author: CustomerAccountId;
    readonly customer: DotyposCustomerId;
    readonly locale: Locale;
    readonly purpose: ReservationPurpose;
    /** The submission's booking instant, which an agent's hold is anchored at. */
    readonly bookedAt: Temporal.Instant;
    /** The customer agent that books, absent for the site and native apps. */
    readonly agent?: BookingAgent["Service"];
  };
  /** What a new Dotypos hold carries, from the customer's quote. */
  readonly checkoutDetails: CheckoutDetails;
  /**
   * Who is coming to an office booked with a people list: the validated
   * list, which the attempt key binds, and its sealed form, which the draft
   * records.
   */
  readonly reservationPeople?: {
    readonly valid: ValidReservationPeople;
    readonly sealed: SealedReservationPeople;
  };
};

/** Set once the attempt releases a booking the customer already had. */
type ReleaseRecord = { readonly releasedEarlier: Ref.Ref<boolean> };

/** Where the attempt's hold stands once the request returns. */
export type ReservationHold =
  /** The request created and attached a new hold. */
  | {
      readonly kind: "created";
      readonly reservationId: WorkspaceReservationId;
      readonly checkoutSessionId: CheckoutSessionId;
      /** The hold deadline stored with the reservation. */
      readonly reservationHoldExpiresAt: Temporal.Instant;
    }
  /**
   * The attempt's live hold, reused for an immediate retry. `pricedFor` is set
   * when another request created it: the customer to quote its Pay state for.
   */
  | {
      readonly kind: "reused";
      readonly reservation: LiveHoldReservation;
      readonly checkoutSessionId: CheckoutSessionId;
      readonly pricedFor?: DotyposCustomerId;
    }
  /** An agent request whose earlier hold has a payment in progress, kept as is. */
  | {
      readonly kind: "payment_pending";
      readonly reservation: WorkspaceReservation;
      readonly checkoutSessionId: CheckoutSessionId;
    }
  /** Another request holds the attempt's hold creation and left nothing reusable. */
  | { readonly kind: "contended" };

interface IReservationHolds {
  /**
   * Finds, reuses, supersedes or creates the hold for one checkout attempt.
   * It never creates a second Dotypos hold for one attempt key: drafts are
   * created behind the checkout session lock, and only the request that
   * claims a draft's hold creation writes to Dotypos. A failed Dotypos write
   * or attach is compensated before the failure surfaces.
   *
   * The caller holds the author's account section, which starting a payment
   * takes as well, so two tabs never both book one visit. A Team Table's
   * capacity section includes it.
   */
  readonly holdForAttempt: (
    request: ReservationHoldRequest
  ) => Effect.Effect<
    ReservationHold,
    Effect.Error<ReturnType<typeof holdForAttemptWithCapacity>>
  >;
}

/**
 * The capabilities holding an attempt uses, captured when the service is
 * built. Only these are captured, so a call keeps its own log annotations,
 * spans and request references.
 */
const holdCapabilities = [
  WorkspaceDatabaseAdvisoryLock,
  WorkspaceReservationRepository,
  WorkspaceAvailabilityService,
  DotyposService,
  WorkspaceTableAssignmentService,
  ReservationHoldCleanupScheduleService,
  CheckoutAnalytics,
  SealedStateKeys,
  TeamTableHoldClaims,
  OpenSpaceTableMoves,
] as const;

type HoldCapabilities =
  | WorkspaceDatabaseAdvisoryLock
  | WorkspaceReservationRepository
  | WorkspaceAvailabilityService
  | DotyposService
  | WorkspaceTableAssignmentService
  | ReservationHoldCleanupScheduleService
  | CheckoutAnalytics
  | SealedStateKeys
  | TeamTableHoldClaims
  | OpenSpaceTableMoves;

/** Reservation hold acquisition for checkout attempts. */
export class ReservationHolds extends Context.Service<
  ReservationHolds,
  IReservationHolds
>()("ReservationHolds") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const services = Context.pick(...holdCapabilities)(
        yield* Effect.context<HoldCapabilities>()
      );
      return ReservationHolds.of({
        holdForAttempt: (request) =>
          holdForAttemptWithCapacity(request).pipe(
            withHoldWaitDeadline,
            Effect.scoped,
            Effect.provideContext(services)
          ),
      });
    })
  );
}

const selectCheckoutAttempt = Effect.fnUntraced(function* (
  request: ReservationHoldRequest
) {
  const { booking, reservation } = request;
  if (!booking.agent) {
    return {
      kind: "attempt",
      checkoutSessionId: request.checkout.sessionId,
      checkoutAttemptId: request.checkout.attemptId,
      supersedeRotated: undefined,
      followsReservationId: null,
    } satisfies AgentCheckout;
  }
  return yield* resolveAgentCheckout({
    bookedAt: booking.bookedAt,
    entryPack: request.entryPack,
    selectionKey: booking.agent.selectionKey,
    clientId: booking.agent.clientId,
    authorAccountId: booking.author,
    checkoutSessionId: request.checkout.sessionId,
    reservation,
  });
});

const isAgentRequestMovedOn = <E>(
  failure: E | AgentRequestMovedOnError
): failure is AgentRequestMovedOnError =>
  failure instanceof AgentRequestMovedOnError;

/**
 * Runs an agent call again from where its request now stands while other calls
 * of the same request move it on. Each round follows another call's progress.
 */
const followAgentRequest = <A, E, R>(
  call: Effect.Effect<A, E | AgentRequestMovedOnError, R>
) =>
  call.pipe(
    Effect.retry({ times: 10, while: isAgentRequestMovedOn }),
    Effect.catchIf(isAgentRequestMovedOn, ({ reservation }) =>
      Effect.fail(new CheckoutAttemptUnavailableError({ reservation }))
    )
  );

const lookupTeamTableDisplacedHolds = Effect.fnUntraced(function* (
  request: ReservationHoldRequest
) {
  const repository = yield* WorkspaceReservationRepository;
  const checkout = yield* selectCheckoutAttempt(request);
  if (checkout.kind !== "attempt") return [];
  const session = yield* findSessionHoldToSupersede(repository, {
    ownBookingChoice: request.checkout.ownBookingChoice,
    checkoutSessionId: checkout.checkoutSessionId,
    checkoutAttemptId: checkout.checkoutAttemptId,
    reservation: request.reservation,
    people: request.reservationPeople?.valid,
    entryPack: request.entryPack,
    author: {
      authorAccountId: request.booking.author,
      agentSelectionKey: request.booking.agent?.selectionKey,
    },
  });
  // An attempt that goes on with its own reservation replaces no other one.
  const replaceable = session.resumed
    ? []
    : yield* findReplaceableOwnHolds({
        author: request.booking.author,
        customer: request.booking.customer,
        ownBookingChoice: request.checkout.ownBookingChoice,
        reservation: request.reservation,
      });
  const rotated =
    checkout.supersedeRotated && request.booking.agent
      ? yield* findRotatedAgentHolds({
          authorAccountId: request.booking.author,
          agentClientId: request.booking.agent.clientId,
          checkoutSessionId: checkout.checkoutSessionId,
          selectionKey: request.booking.agent.selectionKey,
          followsReservationId: checkout.followsReservationId,
        })
      : [];
  const prior = Array.from(
    new Map(
      [...session.supersedes, ...rotated, ...replaceable].map(
        (hold) => [hold.id, hold] as const
      )
    ).values()
  );
  const holds = yield* Effect.forEach(prior, readDisplacedTeamTableHold);
  return holds.filter((hold) => hold !== undefined);
}, followAgentRequest);

/**
 * The account's unpaid holds the request replaces wherever they were made: a
 * reloaded page or another tab books the same visit again, never a second
 * one that could be paid as well. A hold for another person stays. The request
 * is refused when it repeats a booking being paid or paid without its
 * customer's word. A caller that can't ask its customer replaces and repeats
 * nothing: each of its checkouts is a booking of its own.
 */
const findReplaceableOwnHolds = Effect.fnUntraced(function* (input: {
  readonly author: CustomerAccountId;
  readonly customer: DotyposCustomerId;
  readonly ownBookingChoice: OwnBookingChoice | undefined;
  readonly reservation: NormalizedReservationOrder;
}) {
  if (!input.ownBookingChoice) return [];
  const own = yield* findOwnBookings({
    authorAccountId: input.author,
    reservation: input.reservation,
  });
  yield* refuseRepeatedBooking(own, input.ownBookingChoice);
  return own.filter(
    (hold) =>
      hold.dotyposCustomerId === input.customer &&
      findSupersedableHold(hold) !== undefined
  );
});

const holdForAttemptWithCapacity = Effect.fnUntraced(
  function* (request: ReservationHoldRequest) {
    const { booking, reservation, recheckTeamTableAuthority } = request;
    if (
      reservation.kind !== "table" ||
      request.teamTableCapacity ||
      !recheckTeamTableAuthority
    )
      return yield* holdReportingRelease(request);
    return yield* withTeamTableBookingCapacity(
      {
        reservation,
        authorAccountId: booking.author,
        lookupDisplacedHolds: lookupTeamTableDisplacedHolds(request),
      },
      (teamTableCapacity) =>
        recheckTeamTableAuthority.pipe(
          Effect.andThen(
            holdReportingRelease({ ...request, teamTableCapacity })
          )
        )
    );
  },
  (effect, request) =>
    effect.pipe(
      Effect.catchIf(isPlaceTaken, (taken) =>
        request.checkout.ownBookingChoice
          ? explainOwnBookingInTheWay(request, taken)
          : Effect.fail(taken)
      )
    )
);

const isPlaceTaken = <E>(
  failure: E
): failure is Extract<
  E,
  WorkspaceTableUnavailableError | TableAssignmentUnavailableError
> =>
  failure instanceof WorkspaceTableUnavailableError ||
  failure instanceof TableAssignmentUnavailableError;

/**
 * Nothing else is free. When the customer's own booking is at that place and
 * time, the answer leads back to it instead of calling the place taken.
 */
const explainOwnBookingInTheWay = Effect.fnUntraced(function* <
  Taken extends object,
>(request: ReservationHoldRequest, taken: Taken) {
  const booked = findBooked(
    yield* findOwnBookings({
      authorAccountId: request.booking.author,
      reservation: request.reservation,
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Own bookings at a taken place are unknown", {
          cause,
        }).pipe(Effect.as([]))
      )
    )
  );
  return yield* Effect.fail(
    booked
      ? carryEarlierBookingRelease(taken)(
          toCheckoutAttemptBookedError(booked, { noOtherPlace: true })
        )
      : taken
  );
});

/**
 * Holds the attempt's selection. The hold, or the failure, says whether the
 * attempt had already released the customer's earlier booking.
 */
const holdReportingRelease = Effect.fnUntraced(function* (
  request: ReservationHoldRequest
) {
  const releasedEarlier = yield* Ref.make(false);
  const release = Ref.get(releasedEarlier).pipe(
    Effect.map(
      (released): EarlierBookingRelease =>
        released ? { earlierBookingReleased: true } : {}
    )
  );
  const hold = yield* holdForAttempt({ ...request, releasedEarlier }).pipe(
    Effect.catch((failure) =>
      release.pipe(
        Effect.flatMap((mark) =>
          Effect.fail(carryEarlierBookingRelease(mark)(failure))
        )
      )
    )
  );
  return { ...hold, ...(yield* release) };
});

const holdForAttempt = Effect.fn("ReservationHolds.holdForAttempt")(function* (
  request: ReservationHoldRequest & ReleaseRecord
) {
  const { booking } = request;
  const reservation = request.reservation;
  const reservations = yield* WorkspaceReservationRepository;
  const dotypos = yield* DotyposService;
  const checkoutAnalytics = yield* CheckoutAnalytics;
  const teamTableClaims = yield* TeamTableHoldClaims;

  const releaseHoldCreation = (
    creation: HoldCreationClaim,
    holdOutcome?: "entry_pack_unavailable"
  ) =>
    reservations
      .releaseHoldCreation({ ...creation, ...(holdOutcome && { holdOutcome }) })
      .pipe(
        Effect.tapError((releaseCause) =>
          Effect.logError("Reservation hold creation release failed", {
            cause: releaseCause,
          })
        ),
        Effect.ignore
      );

  const holdExpiresAt = getReservationHoldExpiresAt(
    booking.agent === undefined ? Temporal.Now.instant() : booking.bookedAt
  );

  const prepareCheckout = Effect.gen(function* () {
    const checkout = yield* selectCheckoutAttempt(request);
    if (checkout.kind === "payment_pending") return checkout;
    if (checkout.supersedeRotated && booking.agent) {
      yield* supersedeRotatedAgentHolds(
        {
          authorAccountId: booking.author,
          agentClientId: booking.agent.clientId,
          checkoutSessionId: checkout.checkoutSessionId,
          selectionKey: booking.agent.selectionKey,
          followsReservationId: checkout.followsReservationId,
        },
        request,
        request.teamTableCapacity
      );
    }
    const draft = yield* prepareReservationDraft({
      checkoutSessionId: checkout.checkoutSessionId,
      checkoutAttemptId: checkout.checkoutAttemptId,
      reservation,
      ownBookingChoice: request.checkout.ownBookingChoice,
      releasedEarlier: request.releasedEarlier,
      ...(request.teamTableCapacity && {
        teamTableCapacity: request.teamTableCapacity,
      }),
      ...(request.entryPack && { entryPack: request.entryPack }),
      ...(request.reservationPeople && {
        people: request.reservationPeople.valid,
      }),
      draft: {
        ...(request.reservationPeople && {
          reservationPeople: request.reservationPeople.sealed,
        }),
        dotyposCustomerId: booking.customer,
        authorAccountId: booking.author,
        ...(booking.agent && {
          agentClientId: booking.agent.clientId,
          agentSelectionKey: booking.agent.selectionKey,
          agentFollowsReservationId: checkout.followsReservationId,
        }),
        reservationPurpose: booking.purpose,
        reservationDetails: getStoredWorkspaceReservationDetails(reservation),
        locale: booking.locale,
        reservationHoldExpiresAt: holdExpiresAt,
      },
    }).pipe(
      Effect.tap(() =>
        checkoutAnalytics.availabilityResult({
          checkoutAttemptId: request.checkout.attemptId,
          result: "available",
          timestamp: Temporal.Now.instant(),
        })
      ),
      Effect.tapError((error) =>
        Match.value(error).pipe(
          Match.tag("WorkspaceTableUnavailableError", () =>
            checkoutAnalytics.availabilityResult({
              checkoutAttemptId: request.checkout.attemptId,
              result: "unavailable",
              timestamp: Temporal.Now.instant(),
            })
          ),
          Match.orElse(() => Effect.void)
        )
      )
    );
    return { kind: "prepared" as const, ...draft };
  });
  const preparedDraft = yield* followAgentRequest(prepareCheckout);
  if (preparedDraft.kind === "payment_pending")
    return preparedDraft satisfies ReservationHold;

  /**
   * After a lost reply or an interrupted request, keeps the creation for the
   * customer's next try or hold cleanup to settle. Does nothing when the
   * creation already released, attached or failed with an outcome.
   */
  const markHoldCreationUnconfirmed = Effect.fnUntraced(
    function* (creation: HoldCreationClaim) {
      const { id } = creation;
      const marked = yield* reservations.markHoldCreationUnconfirmed({
        ...creation,
        reservationHoldExpiresAt: holdExpiresAt,
      });
      if (!marked) return;
      yield* Effect.logWarning(
        "Workspace reservation hold creation left unconfirmed"
      );
      yield* enqueueReservationHoldCleanup({
        orderId: id,
        reservationHoldExpiresAt: holdExpiresAt,
      });
    },
    (effect) =>
      effect.pipe(
        Effect.tapError((cause) =>
          Effect.logError("Unconfirmed hold creation marker failed", { cause })
        ),
        Effect.ignore
      )
  );

  /**
   * Another request claimed the draft's hold creation: reuses the hold it
   * created for an immediate retry, or reports the conflict.
   */
  const resumeClaimConflict = Effect.fnUntraced(function* (
    reservationDraft: WorkspaceReservation,
    checkoutSessionId: CheckoutSessionId
  ) {
    const settledReservation =
      reservation.kind === "table"
        ? yield* reservations.findById(reservationDraft.id)
        : yield* waitForPendingReservationTransition({
            reservations,
            reservationId: reservationDraft.id,
          });
    const claimConflictReservation =
      settledReservation && isUnconfirmedNow(settledReservation)
        ? yield* settleUnconfirmedHold({
            reservations,
            reservation: settledReservation,
            reservationHoldExpiresAt: holdExpiresAt,
            ...(request.entryPack && { entryPack: request.entryPack }),
          })
        : settledReservation;
    // A missing reservation keeps the draft's fields.
    yield* Effect.annotateLogsScoped({
      claimConflictReservationFound: claimConflictReservation !== null,
      ...(claimConflictReservation &&
        reservationLogFields(claimConflictReservation)),
    });

    if (
      claimConflictReservation &&
      isReusableSubmissionReservation(claimConflictReservation)
    ) {
      yield* Effect.logInfo(
        "Existing workspace reservation hold reused for an immediate retry"
      );

      const pricedFor = yield* getDotyposCustomerId(
        claimConflictReservation.dotyposCustomerId
      );

      yield* reservations.updateReservationDetails({
        id: claimConflictReservation.id,
        reservationDetails: getStoredWorkspaceReservationDetails(reservation),
        locale: booking.locale,
      });
      yield* enqueueReservationHoldCleanup({
        orderId: claimConflictReservation.id,
        reservationHoldExpiresAt:
          claimConflictReservation.reservationHoldExpiresAt,
      });
      yield* checkoutAnalytics.reservationStarted({
        reservation: claimConflictReservation,
        timestamp: claimConflictReservation.createdAt,
      });
      yield* Effect.logInfo("Workspace reservation checkout prep ready");

      return {
        kind: "reused",
        reservation: claimConflictReservation,
        checkoutSessionId,
        pricedFor,
      } satisfies ReservationHold;
    }

    yield* Effect.logError("Workspace reservation hold creation claim failed");

    return { kind: "contended" } satisfies ReservationHold;
  });

  /** Resumes the draft's hold, or creates it in Dotypos and attaches it. */
  const holdReservationDraft = Effect.fnUntraced(function* ({
    checkoutSessionId,
    reservationDraft,
  }: Omit<typeof preparedDraft, "kind">) {
    yield* Effect.annotateLogsScoped({
      ...reservationLogFields(reservationDraft),
      checkoutSessionKey: reservationDraft.checkoutSessionKey,
      checkoutAttemptKey: reservationDraft.checkoutAttemptKey,
    });

    // A draft another account authored isn't this account's to resume.
    if (reservationDraft.authorAccountId !== booking.author) {
      return yield* new CheckoutAttemptUnavailableError({
        reservation: reservationDraft,
      });
    }
    yield* Effect.logInfo("Workspace reservation draft ready");

    if (isReusableSubmissionReservation(reservationDraft)) {
      yield* Effect.logInfo(
        "Existing workspace reservation hold reused for an immediate retry"
      );
      yield* reservations.updateReservationDetails({
        id: reservationDraft.id,
        reservationDetails: getStoredWorkspaceReservationDetails(reservation),
        locale: booking.locale,
      });
      yield* enqueueReservationHoldCleanup({
        orderId: reservationDraft.id,
        reservationHoldExpiresAt: reservationDraft.reservationHoldExpiresAt,
      });
      yield* checkoutAnalytics.reservationStarted({
        reservation: reservationDraft,
        timestamp: reservationDraft.createdAt,
      });
      yield* Effect.logInfo("Workspace reservation checkout prep ready");

      return {
        kind: "reused",
        reservation: reservationDraft,
        checkoutSessionId,
      } satisfies ReservationHold;
    }

    const interval = yield* getWorkspaceReservationInterval(
      request.checkoutDetails.reservation
    );
    const createAndAttachHold = Effect.fnUntraced(function* (
      creation: HoldCreationClaim
    ) {
      const { checkoutDetails, entryPack } = request;
      if (entryPack) {
        const availability = yield* WorkspaceAvailabilityService;
        yield* ensureEntryPackWorkstationRequired(availability, request).pipe(
          Effect.andThen(
            reservations.checkEntryPackAvailable(reservationDraft.id, entryPack)
          ),
          Effect.tapError((cause) =>
            releaseHoldCreation(
              creation,
              cause._tag === "EntryPackUnavailableError"
                ? "entry_pack_unavailable"
                : undefined
            )
          )
        );
      }
      yield* Effect.annotateLogsScoped(
        checkoutDetailsLogFields(checkoutDetails)
      );

      const created = yield* Effect.gen(function* () {
        const selected = checkoutDetails.reservation;
        const create = {
          paymentOrderId: reservationDraft.id,
          dotyposCustomerId: booking.customer,
          checkoutDetails,
          reservation: selected,
          status: "NEW",
          allowPassDayMove: true,
        } as const;
        if (selected.kind !== "table") {
          return {
            record: yield* createWorkspaceDotyposReservation(create),
            team: undefined,
          };
        }
        const unavailable = new WorkspaceTableUnavailableError({
          date: getReservationDateBounds(selected).first.toString(),
          reservation: { kind: selected.kind },
        });
        if (!request.teamTableCapacity) return yield* unavailable;
        const receipt = yield* teamTableClaims.create({
          reservationId: reservationDraft.id,
          customerId: booking.customer,
          reservation: selected,
          owner: { purpose: "checkout" },
          assign: request.teamTableCapacity.assignTableId,
          note: formatWorkspaceReservationNote(create),
        });
        if (receipt.kind === "released") {
          yield* teamTableClaims.finishCheckout(
            receipt.claim,
            Temporal.Now.instant()
          );
        }
        if (receipt.kind !== "active") return yield* unavailable;
        return {
          record: receipt.record,
          team: { claims: teamTableClaims, claim: receipt.claim },
        };
      }).pipe(
        Effect.tapError(
          Effect.fn(function* (cause) {
            yield* Effect.logError(
              "Workspace Dotypos reservation hold creation failed",
              {
                cause,
              }
            );

            const retained =
              checkoutDetails.reservation.kind === "table" &&
              (yield* teamTableClaims.find(reservationDraft.id).pipe(
                Effect.map((claim) => claim !== undefined),
                Effect.orElseSucceed(() => true)
              ));
            // Dotypos may hold the booking after an unclear answer, so the
            // draft isn't free: the exit below marks it unconfirmed.
            const unconfirmed =
              Predicate.isTagged(cause, "DotyposUncertain") &&
              checkoutDetails.reservation.kind !== "table";
            if (!retained && !unconfirmed) yield* releaseHoldCreation(creation);
          })
        )
      );
      const dotyposReservation = created.record;
      yield* Effect.annotateLogsScoped(
        dotyposReservationLogFields(dotyposReservation)
      );

      const dotyposReservationId = dotyposReservation.id;
      yield* Effect.logInfo("Workspace Dotypos reservation hold created");

      const reservationCreatedAt = Temporal.Now.instant();
      if (created.team) {
        yield* attachTeamTableCheckoutHold({
          ...created.team,
          reservations,
          record: dotyposReservation,
          customerId: booking.customer,
          now: reservationCreatedAt,
          reservationHoldExpiresAt: holdExpiresAt,
        });
        return reservationCreatedAt;
      }

      yield* reservations
        .attachHold({
          ...creation,
          dotyposReservationId,
          reservationCreatedAt,
          reservationHoldExpiresAt: holdExpiresAt,
          ...(entryPack && { entryPack }),
        })
        .pipe(
          Effect.catch(
            Effect.fn(function* (cause) {
              // The attach can commit and lose its answer, and another try or
              // hold cleanup can take this booking over from a request they
              // count as dead. Whatever the reservation carries, or can't be
              // read to carry, isn't this request's to cancel.
              const stored = yield* reservations
                .findById(reservationDraft.id)
                .pipe(Effect.mapError(() => cause));
              if (stored?.dotyposReservationId === dotyposReservationId) {
                if (stored.reservationState === "held") return;
                return yield* cause;
              }
              yield* Effect.logError(
                "Workspace reservation hold attach failed; cancelling Dotypos hold",
                {
                  cause,
                }
              );

              yield* dotypos.cancelReservation(dotyposReservationId).pipe(
                Effect.catch(
                  Effect.fn(function* (cancelCause) {
                    yield* Effect.logFatal(
                      "Workspace reservation hold attach cleanup failed",
                      {
                        reservationDraftId: reservationDraft.id,
                        dotyposReservationId,
                        cause: cancelCause,
                      }
                    );

                    const cleanupDeadline = yield* reservations
                      .markAttachFailedCancellationRequired({
                        ...creation,
                        dotyposReservationId,
                        reservationCreatedAt: Temporal.Now.instant(),
                        ...(entryPack
                          ? holdOutcomeColumns("cancellation_owed")
                          : explainedFailureColumns(
                              "attach_failed_cancel_failed"
                            )),
                      })
                      .pipe(
                        Effect.tapError((markerCause) =>
                          Effect.logFatal(
                            "Workspace reservation hold attach cleanup marker failed",
                            {
                              reservationDraftId: reservationDraft.id,
                              dotyposReservationId,
                              cause: markerCause,
                            }
                          )
                        )
                      );

                    if (entryPack) {
                      yield* enqueueReservationHoldCleanup({
                        orderId: reservationDraft.id,
                        reservationHoldExpiresAt: cleanupDeadline,
                      });
                    }

                    yield* Effect.logWarning(
                      "Workspace reservation hold cancellation marked for retry",
                      {
                        reservationDraftId: reservationDraft.id,
                        dotyposReservationId,
                      }
                    );
                    return yield* cancelCause;
                  })
                )
              );
              yield* releaseHoldCreation(
                creation,
                cause._tag === "EntryPackUnavailableError"
                  ? "entry_pack_unavailable"
                  : undefined
              );

              return yield* cause;
            })
          )
        );
      yield* Effect.logInfo("Workspace reservation hold attached");
      return reservationCreatedAt;
    });

    const reservationCreatedAt = yield* Effect.uninterruptibleMask(
      Effect.fnUntraced(function* (restore) {
        const claimedAt = yield* reservations.claimHoldCreation(
          reservationDraft.id
        );
        if (!claimedAt) return undefined;
        const creation = { id: reservationDraft.id, claimedAt };
        yield* Effect.logDebug("Workspace reservation hold creation claimed");

        // Competing requests must still observe the claim while a request
        // waits for capacity, but an interrupted waiter has sent no POST.
        let waitingForCapacity = true;
        const book = Effect.sync(() => {
          waitingForCapacity = false;
        }).pipe(Effect.andThen(createAndAttachHold(creation)));
        const capacity =
          request.checkoutDetails.reservation.kind === "table" &&
          request.teamTableCapacity
            ? book.pipe(Effect.uninterruptible)
            : withWorkspaceReservationCapacity(interval, book);
        return yield* restore(capacity).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void;
            if (waitingForCapacity) return releaseHoldCreation(creation);
            return request.checkoutDetails.reservation.kind === "table"
              ? Effect.void
              : markHoldCreationUnconfirmed(creation);
          })
        );
      })
    );
    if (reservationCreatedAt === undefined) {
      return yield* resumeClaimConflict(reservationDraft, checkoutSessionId);
    }

    yield* enqueueReservationHoldCleanup({
      orderId: reservationDraft.id,
      reservationHoldExpiresAt: holdExpiresAt,
    });
    yield* checkoutAnalytics.reservationStarted({
      reservation: { id: reservationDraft.id },
      timestamp: reservationCreatedAt,
    });

    yield* Effect.logInfo("Workspace reservation checkout prep ready");

    return {
      kind: "created",
      reservationId: reservationDraft.id,
      checkoutSessionId,
      reservationHoldExpiresAt: holdExpiresAt,
    } satisfies ReservationHold;
  });

  return yield* holdReservationDraft(preparedDraft);
});

const decodeDotyposCustomerId = Schema.decodeUnknownEffect(
  DotyposCustomerIdSchema
);

export const getDotyposCustomerId = Effect.fn(
  "prepareWorkspacePayState.getDotyposCustomerId"
)((value: string | undefined) =>
  decodeDotyposCustomerId(value).pipe(
    Effect.mapError(
      () =>
        new MissingDotyposId({
          entity: "customer",
          message: "Dotypos customer is missing a valid ID",
        })
    )
  )
);

/** A held reservation whose stored hold deadline is still ahead. */
type LiveHoldReservation = WorkspaceReservation & {
  readonly reservationHoldExpiresAt: Temporal.Instant;
};

/**
 * Whether a retry may reuse the reservation's hold. A hold without a stored
 * deadline can't be paid, so it is never reused.
 */
const isReusableSubmissionReservation = (
  reservation: WorkspaceReservation
): reservation is LiveHoldReservation =>
  reservation.reservationState === "held" &&
  reservation.paymentState === "not_started" &&
  Boolean(reservation.dotyposReservationId) &&
  reservation.reservationHoldExpiresAt !== null &&
  Temporal.Instant.compare(
    reservation.reservationHoldExpiresAt,
    Temporal.Now.instant()
  ) > 0;

/**
 * A session's current reservation another account authored is never this
 * account's to supersede: the submission starts its own session instead.
 */
const isAnotherAccountsReservation = (
  reservation: WorkspaceReservation,
  authorAccountId: CustomerAccountId | null
) =>
  reservation.authorAccountId !== null &&
  reservation.authorAccountId !== authorAccountId;

/**
 * A reservation the customer never had a hold from: a replaced draft, or an
 * unconfirmed creation whose booking never appeared or that hold cleanup found
 * after the hold's deadline. The times tell the last even once a failed
 * cancellation recorded its own reason.
 */
const wasNeverHeld = (reservation: WorkspaceReservation) =>
  reservation.holdOutcome === "unconfirmed" ||
  reservation.holdOutcome === "replaced" ||
  reservation.holdOutcome === "left_for_staff" ||
  (reservation.paymentState === "not_started" &&
    reservation.reservationCreatedAt !== null &&
    reservation.reservationHoldExpiresAt !== null &&
    Temporal.Instant.compare(
      reservation.reservationCreatedAt,
      reservation.reservationHoldExpiresAt
    ) >= 0);

/** One request's claim on a draft's hold creation. */
type HoldCreationClaim = {
  readonly id: WorkspaceReservationId;
  readonly claimedAt: Temporal.Instant;
};

export const enqueueReservationHoldCleanup = Effect.fn(
  "preparePayState.enqueueReservationHoldCleanup"
)(function* (input: {
  readonly orderId: WorkspaceReservationId;
  readonly reservationHoldExpiresAt: Temporal.Instant | null;
}) {
  if (!input.reservationHoldExpiresAt) {
    yield* Effect.logWarning(
      "Workspace reservation hold cleanup enqueue skipped: missing hold expiry",
      { orderId: input.orderId }
    );
    return;
  }

  const cleanupSchedule = yield* ReservationHoldCleanupScheduleService;
  const enqueue = cleanupSchedule
    .enqueueCleanup({
      orderId: input.orderId,
      reservationHoldExpiresAt: input.reservationHoldExpiresAt,
    })
    .pipe(
      Effect.tapError((cause) =>
        Effect.logError("Workspace reservation hold cleanup enqueue failed", {
          orderId: input.orderId,
          cause,
        })
      )
    );

  yield* enqueue.pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(2),
      orElse: () =>
        Effect.logWarning(
          "Workspace reservation hold cleanup enqueue timed out",
          {
            orderId: input.orderId,
          }
        ),
    }),
    Effect.ignore
  );
});

class PendingReservationTransition extends Data.TaggedError(
  "PendingReservationTransition"
)<{
  readonly reservation: WorkspaceReservation;
}> {}

/**
 * How long one submission may wait, over all its waits, for reservations other
 * requests are working on. The app gives up on an answer after 15 seconds, and
 * the submission keeps its account's other bookings waiting meanwhile, so it
 * has to end well before and still leave time to book.
 */
const holdWaitBudget = Duration.seconds(7);

/** When this submission stops waiting, in the clock's milliseconds. */
class HoldWaitDeadline extends Context.Service<HoldWaitDeadline, number>()(
  "HoldWaitDeadline"
) {}

const withHoldWaitDeadline = Effect.provideServiceEffect(
  HoldWaitDeadline,
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => now + Duration.toMillis(holdWaitBudget))
  )
);

/** Polls at least every second, and a last time once the deadline is there. */
const pendingTransitionPollPolicy = (deadline: number) =>
  Schedule.exponential("250 millis").pipe(
    Schedule.modifyDelay(({ duration }) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) =>
          Duration.min(
            Duration.min(duration, Duration.seconds(1)),
            Duration.millis(Math.max(0, deadline - now))
          )
        )
      )
    )
  );

const waitForPendingReservationTransition = Effect.fn(
  "preparePayState.waitForPendingReservationTransition"
)(function* (input: {
  readonly reservations: IWorkspaceReservationRepository;
  readonly reservationId: WorkspaceReservationId;
}) {
  const deadline = yield* HoldWaitDeadline;
  const findSettledReservation = input.reservations
    .findById(input.reservationId)
    .pipe(
      Effect.flatMap((reservation) => {
        if (
          !isHoldTransitionPending(reservation) ||
          isUnconfirmedNow(reservation)
        ) {
          return Effect.succeed(reservation);
        }

        return Effect.logWarning(
          "Waiting for in-flight workspace reservation transition"
        ).pipe(
          Effect.andThen(
            Effect.fail(new PendingReservationTransition({ reservation }))
          )
        );
      })
    );

  return yield* findSettledReservation.pipe(
    Effect.retry({
      schedule: pendingTransitionPollPolicy(deadline),
      while: (error) =>
        Predicate.isTagged(error, "PendingReservationTransition")
          ? Clock.currentTimeMillis.pipe(Effect.map((now) => now < deadline))
          : Effect.succeed(false),
    }),
    Effect.catchTag("PendingReservationTransition", (error) =>
      Effect.succeed(error.reservation)
    )
  );
});

export class CheckoutAttemptUnavailableError extends Data.TaggedError(
  "CheckoutAttemptUnavailableError"
)<{
  readonly reservation: WorkspaceReservation;
  /** Another request still works on it, so the same submission can work soon. */
  readonly stillInProgress?: true;
}> {}

/**
 * Cancels the Dotypos hold of a reservation claimed for supersession. A hold
 * Dotypos no longer keeps pending is never cancelled. A failed cancellation
 * is recorded on the reservation and yields false.
 */
const cancelSupersededHold = Effect.fn("preparePayState.cancelSupersededHold")(
  function* (input: {
    readonly reservationId: WorkspaceReservationId;
    readonly claimedAt: Temporal.Instant;
    readonly dotyposReservationId: DotyposReservationId;
  }) {
    const holdRelease = yield* DotyposHoldRelease;
    const { reservationId, dotyposReservationId } = input;
    return yield* holdRelease
      .release({
        reservationId,
        claimedAt: input.claimedAt,
        dotyposReservationId,
        liveStatus: "require_new",
        failureCode: "checkout_supersession_cancel_failed",
      })
      .pipe(
        Effect.flatMap((release) =>
          Predicate.isString(release)
            ? Effect.succeed(true)
            : Effect.logError(
                "Checkout supersession refused to cancel a non-pending Dotypos reservation",
                { reservationId, dotyposReservationId, status: release.refused }
              ).pipe(Effect.as(false))
        ),
        Effect.catch((cause) =>
          Effect.logError("Checkout supersession Dotypos cancellation failed", {
            reservationId,
            dotyposReservationId,
            cause,
          }).pipe(Effect.as(false))
        )
      );
  },
  Effect.provide(DotyposHoldRelease.Default)
);

/** A reservation whose hold creation or cancellation is still in flight. */
const isHoldTransitionPending = (
  reservation: WorkspaceReservation | null | undefined
): reservation is WorkspaceReservation & {
  readonly reservationState: "creating_hold" | "cancelling";
} =>
  reservation?.reservationState === "creating_hold" ||
  reservation?.reservationState === "cancelling";

type ReservationDraftRequest = {
  readonly checkoutSessionId: CheckoutSessionId;
  readonly checkoutAttemptId: CheckoutAttemptId;
  readonly reservation: NormalizedReservationOrder;
  readonly ownBookingChoice: OwnBookingChoice | undefined;
  readonly releasedEarlier: ReleaseRecord["releasedEarlier"];
  readonly entryPack?: EntryPackRedemption;
  readonly people?: ValidReservationPeople;
  readonly teamTableCapacity?: TeamTableBookingCapacity;
  readonly draft: Omit<
    CreateWorkspaceReservationInput,
    "checkoutSessionKey" | "checkoutAttemptKey"
  > & { readonly reservationHoldExpiresAt: Temporal.Instant };
};

type ReservationDraftServices = {
  readonly reservations: IWorkspaceReservationRepository;
  readonly availability: typeof WorkspaceAvailabilityService.Service;
};

const ensureEntryPackWorkstationRequired = Effect.fnUntraced(function* (
  availability: ReservationDraftServices["availability"],
  request: Pick<ReservationHoldRequest, "entryPack" | "reservation">
) {
  const { entryPack, reservation } = request;
  if (
    entryPack?.tier === "reserved-desk" &&
    reservation.kind === "cowork" &&
    reservation.monitorOption
  ) {
    const bareDeskAvailable = yield* availability
      .ensureAvailable(
        { ...reservation, monitorOption: undefined },
        { allowPassDayMove: true }
      )
      .pipe(
        Effect.as(true),
        Effect.catchTag("WorkspaceTableUnavailableError", () =>
          Effect.succeed(false)
        )
      );
    if (bareDeskAvailable) return yield* new EntryPackUnavailableError({});
  }
});

/** Whose submission walks the sessions, and whether an agent sends it. */
type SessionAuthor = Pick<
  ReservationDraftRequest["draft"],
  "authorAccountId" | "agentSelectionKey"
>;

type CheckoutSessionKeys = Effect.Success<
  ReturnType<typeof deriveCheckoutSessionKeys>
>;
type CheckoutAttemptKeys = Effect.Success<
  ReturnType<typeof deriveCheckoutAttemptKeys>
>;

/**
 * One pass of draft preparation: the attempt's draft is ready, or the
 * preparation looks again, in the same or a rotated checkout session.
 */
type ReservationDraftStep =
  | {
      readonly kind: "prepared";
      readonly checkoutSessionId: CheckoutSessionId;
      readonly reservationDraft: WorkspaceReservation;
    }
  | {
      readonly kind: "retry";
      readonly checkoutSessionId: CheckoutSessionId;
      /** The reservation an attempt used its own session to move past. */
      readonly rotatedPast?: WorkspaceReservation;
    };

/**
 * Moves a submission whose session can't take its attempt into the attempt's
 * own session, once. A submission already there is refused.
 */
const rotateCheckoutSession = (input: {
  readonly checkoutSessionId: CheckoutSessionId;
  readonly checkoutAttemptId: CheckoutAttemptId;
  readonly reservation: WorkspaceReservation;
}) =>
  input.checkoutSessionId ===
  promoteCheckoutAttemptToSessionId(input.checkoutAttemptId)
    ? Effect.fail(
        new CheckoutAttemptUnavailableError({ reservation: input.reservation })
      )
    : Effect.succeed({
        kind: "retry",
        checkoutSessionId: promoteCheckoutAttemptToSessionId(
          input.checkoutAttemptId
        ),
        rotatedPast: input.reservation,
      } satisfies ReservationDraftStep);

/** Follows an attempt's session steps, and refuses a second rotation. */
const makeSessionWalk = (startsAt: CheckoutSessionId) => {
  let checkoutSessionId = startsAt;
  let rotated = false;
  return {
    current: () => checkoutSessionId,
    follow: (step: ReservationDraftStep) => {
      if (step.kind === "retry" && step.rotatedPast) {
        if (rotated) {
          return Effect.fail(
            new CheckoutAttemptUnavailableError({
              reservation: step.rotatedPast,
            })
          );
        }
        rotated = true;
      }
      checkoutSessionId = step.checkoutSessionId;
      return Effect.void;
    },
  };
};

/**
 * A hold a changed form gave up. It is the last one of its session only while
 * no replacement could be made there, such as when Dotypos didn't cancel it.
 */
const isSuperseded = (reservation: WorkspaceReservation) =>
  reservation.cancellationCause === "checkout_superseded";

/** Whether tries past the reservation go to a session named after it. */
const continuesInOwnSession = (
  reservation: WorkspaceReservation,
  author: SessionAuthor
) =>
  !author.agentSelectionKey &&
  !isAnotherAccountsReservation(reservation, author.authorAccountId) &&
  (isUnconfirmedNow(reservation) ||
    wasNeverHeld(reservation) ||
    isSuperseded(reservation));

/**
 * Moves a submission past a reservation it can't continue. One that never was
 * the customer's hold, or that they gave up for a changed form,
 * doesn't use up the attempt's rotation: a session named after it takes the
 * next try, and every later one finds its way there and replaces that hold.
 * Agent requests start a new attempt each time, so their rotation always leads
 * to a session of its own.
 */
const leaveReservationSession = (input: {
  readonly checkoutSessionId: CheckoutSessionId;
  readonly checkoutAttemptId: CheckoutAttemptId;
  readonly reservation: WorkspaceReservation;
  readonly author: SessionAuthor;
}) => {
  const { reservation } = input;
  return continuesInOwnSession(reservation, input.author)
    ? Effect.succeed({
        kind: "retry",
        checkoutSessionId: checkoutSessionIdSchema.make(
          `after-${reservation.id}`
        ),
      } satisfies ReservationDraftStep)
    : rotateCheckoutSession(input);
};

const getSessionReservationAction = (
  reservation: WorkspaceReservation,
  authorAccountId: CustomerAccountId | null
) => {
  if (reservation.reservationState === "draft")
    return isAnotherAccountsReservation(reservation, authorAccountId)
      ? "rotate"
      : "replace";
  if (
    isUnconfirmedNow(reservation) &&
    !isAnotherAccountsReservation(reservation, authorAccountId)
  )
    return "adopt";
  if (isHoldTransitionPending(reservation)) return "wait";
  if (isAnotherAccountsReservation(reservation, authorAccountId))
    return "rotate";
  return findSupersedableHold(reservation) ? "supersede" : "rotate";
};

type DraftAttemptSelection = Pick<
  ReservationDraftRequest,
  "checkoutAttemptId" | "reservation" | "people" | "entryPack"
>;

const getDraftAttemptKeys = (
  request: DraftAttemptSelection,
  checkoutSessionId: CheckoutSessionId
) =>
  deriveCheckoutAttemptKeys({
    checkoutSessionId,
    checkoutAttemptId: request.checkoutAttemptId,
    reservation: request.reservation,
    people: request.people,
    ...(request.entryPack && { entryPackId: request.entryPack.passId }),
  });

const readCurrentDraftSession = Effect.fnUntraced(function* (
  reservations: IWorkspaceReservationRepository,
  checkoutSessionId: CheckoutSessionId,
  author: SessionAuthor
) {
  const sessionKeys = yield* deriveCheckoutSessionKeys(checkoutSessionId);
  // Keep using the session key stored by its first row across Pay-state key rotations.
  const storedKey = yield* reservations.findStoredCheckoutSessionKey(
    sessionKeys.accepted
  );
  const sessionKey = storedKey ?? sessionKeys.current;
  const current =
    yield* reservations.findCurrentByCheckoutSessionKey(sessionKey);
  // A session whose unconfirmed creation is cleaned up looks empty, while its
  // tries, and maybe their hold, went on elsewhere.
  const latest =
    current || !storedKey
      ? null
      : yield* reservations.findLatestByCheckoutSessionKey(storedKey);
  return {
    sessionKeys,
    sessionKey,
    current:
      current ??
      (latest && continuesInOwnSession(latest, author) ? latest : null),
  };
});

/**
 * Refuses a changed form whose booking is being paid: that payment comes
 * first, so an edit never leaves a second order to pay beside it. Its
 * customer can still ask for another booking, and a caller that can't ask
 * them books it as before.
 */
const refuseEditDuringPayment = (
  current: WorkspaceReservation,
  input: {
    readonly author: SessionAuthor;
    readonly ownBookingChoice: OwnBookingChoice | undefined;
  }
) =>
  !input.ownBookingChoice ||
  isAnotherAccountsReservation(current, input.author.authorAccountId) ||
  !isAwaitingPayment(current)
    ? Effect.void
    : refuseRepeatedBooking([current], input.ownBookingChoice);

/** Follows draft preparation's session rotation without settling or cancelling any row. */
const findSessionHoldToSupersede = Effect.fnUntraced(function* (
  reservations: IWorkspaceReservationRepository,
  input: DraftAttemptSelection & {
    readonly checkoutSessionId: CheckoutSessionId;
    readonly author: SessionAuthor;
    readonly ownBookingChoice: OwnBookingChoice | undefined;
  }
) {
  const resumed = { resumed: true, supersedes: [] };
  const nothing = { resumed: false, supersedes: [] };
  const walk = makeSessionWalk(input.checkoutSessionId);
  while (true) {
    const checkoutSessionId = walk.current();
    const attemptKeys = yield* getDraftAttemptKeys(input, checkoutSessionId);
    const existingAttempt = yield* reservations.findByAttemptKeys(
      attemptKeys.accepted
    );
    if (existingAttempt) {
      // Pending provider receipt recovery belongs to draft preparation.
      if (
        isHoldTransitionPending(existingAttempt) &&
        !isReplaced(existingAttempt)
      )
        return resumed;
      const next = yield* continueExistingAttempt({
        ...input,
        checkoutSessionId,
        reservation: existingAttempt,
      });
      if (next.kind === "prepared") return resumed;
      yield* walk.follow(next);
      continue;
    }

    const { current } = yield* readCurrentDraftSession(
      reservations,
      checkoutSessionId,
      input.author
    );
    if (!current) return nothing;
    yield* refuseEditDuringPayment(current, input);

    const action = getSessionReservationAction(
      current,
      input.author.authorAccountId
    );
    if (action === "supersede")
      return { resumed: false, supersedes: [current] };
    // Preparation replaces the draft, which holds nothing.
    if (action === "replace") return nothing;
    if (action === "wait")
      return yield* new CheckoutAttemptUnavailableError({
        reservation: current,
      });
    yield* walk.follow(
      yield* leaveReservationSession({
        ...input,
        checkoutSessionId,
        reservation: current,
      })
    );
  }
});

const isUnconfirmedNow = (reservation: WorkspaceReservation) =>
  isUnconfirmedHoldCreation(reservation, Temporal.Now.instant());

const isReplaced = (reservation: WorkspaceReservation) =>
  reservation.holdOutcome === "replaced";

/**
 * Settles a creation whose reply was lost for a customer who tries again, and
 * returns the reservation as it then stands: `held` once the booking Dotypos
 * made is attached, or replaced when Dotypos shows no booking, or one staff
 * changed, confirmed or cancelled. Exactly one of the two wins, whatever runs
 * beside it, so a booking is never taken over once another may stand in for
 * it. The caller books past a replaced reservation under another one; its
 * booking, if it arrives late, still names only this one, and hold cleanup
 * settles it.
 */
const settleUnconfirmedHold = Effect.fn(
  "ReservationHolds.settleUnconfirmedHold"
)(function* (input: {
  readonly reservations: IWorkspaceReservationRepository;
  readonly reservation: WorkspaceReservation;
  readonly reservationHoldExpiresAt: Temporal.Instant;
  readonly entryPack?: EntryPackRedemption;
}) {
  const { reservations, entryPack } = input;
  let { reservation } = input;
  while (isUnconfirmedNow(reservation) && !isReplaced(reservation)) {
    const { id, updatedAt: attemptedAt } = reservation;
    const hold = yield* findUnconfirmedHold(reservation);
    if (hold.kind === "found" && hold.record.status === "NEW") {
      yield* reservations
        .attachHold({
          id,
          claimedAt: attemptedAt,
          dotyposReservationId: hold.record.id,
          reservationCreatedAt: Temporal.Now.instant(),
          reservationHoldExpiresAt: input.reservationHoldExpiresAt,
          ...(entryPack && { entryPack }),
        })
        .pipe(
          Effect.tap(() =>
            Effect.logInfo("Unconfirmed workspace reservation hold adopted")
          ),
          // A concurrent try or hold cleanup settled it first.
          Effect.catchTag("WorkspaceReservationStateError", () => Effect.void)
        );
    } else {
      yield* reservations.replaceHoldCreation({ id, attemptedAt });
    }
    const settled = yield* reservations.findById(id);
    if (!settled) break;
    reservation = settled;
  }
  return reservation;
});

/** The attempt's own reservation, once no hold transition is in flight. */
const attachTeamTableCheckoutHold = Effect.fn(
  "ReservationHolds.attachTeamTableHold"
)(function* ({
  reservations,
  claims,
  claim,
  record,
  customerId,
  now,
  reservationHoldExpiresAt,
}: {
  readonly reservations: IWorkspaceReservationRepository;
  readonly claims: TeamTableHoldClaims["Service"];
  readonly claim: NonNullable<
    Effect.Success<ReturnType<TeamTableHoldClaims["Service"]["find"]>>
  >;
  readonly record: DotyposReservation;
  readonly customerId: DotyposCustomerId;
  readonly now: Temporal.Instant;
  readonly reservationHoldExpiresAt: Temporal.Instant;
}) {
  const id = claim.reservationId;
  yield* reservations
    .attachHold({
      id,
      dotyposReservationId: record.id,
      reservationCreatedAt: now,
      reservationHoldExpiresAt,
    })
    .pipe(
      Effect.catch(
        Effect.fnUntraced(function* (cause) {
          const persisted = yield* reservations.findById(id);
          if (
            persisted?.dotyposReservationId === record.id &&
            persisted.reservationState === "held"
          )
            return;
          yield* claims.requestCancellation(claim, now);
          const cancelled = yield* claims
            .cancel(claim, customerId, record)
            .pipe(
              Effect.catch((failure) =>
                Effect.logWarning("Team Table attach compensation is pending", {
                  failure,
                }).pipe(Effect.as(false))
              )
            );
          if (cancelled) {
            yield* claims.finishCheckout(claim, now, record.id);
          } else {
            const deadline =
              yield* reservations.markAttachFailedCancellationRequired({
                id,
                dotyposReservationId: record.id,
                reservationCreatedAt: now,
                ...explainedFailureColumns("attach_failed_cancel_failed"),
              });
            yield* enqueueReservationHoldCleanup({
              orderId: id,
              reservationHoldExpiresAt: deadline,
            });
          }
          return yield* cause;
        })
      )
    );
  yield* claims.attached(claim, record.id, now);
});

const findSettledAttemptReservation = Effect.fnUntraced(function* (
  reservations: IWorkspaceReservationRepository,
  checkoutAttemptKeys: CheckoutAttemptKeys,
  request: Pick<ReservationDraftRequest, "draft" | "entryPack">
) {
  let existingAttempt = yield* reservations.findByAttemptKeys(
    checkoutAttemptKeys.accepted
  );
  if (
    existingAttempt?.reservationState === "creating_hold" &&
    existingAttempt.reservationDetails.kind === "table"
  ) {
    const { id, reservationHoldExpiresAt, dotyposCustomerId } = existingAttempt;
    const now = Temporal.Now.instant();
    const claims = yield* TeamTableHoldClaims;
    if (
      reservationHoldExpiresAt &&
      Temporal.Instant.compare(reservationHoldExpiresAt, now) > 0
    ) {
      const claim = yield* claims.find(id);
      const customerId = yield* getDotyposCustomerId(dotyposCustomerId);
      const receipt =
        claim?.purpose === "checkout" && !claim.cancelRequestedAt
          ? yield* claims.inspect(claim, customerId)
          : undefined;
      if (
        claim &&
        receipt?.kind === "active" &&
        receipt.record.status === "NEW"
      ) {
        yield* claims.remember(claim, [receipt.record.id]);
        yield* attachTeamTableCheckoutHold({
          claims,
          claim,
          reservations,
          record: receipt.record,
          customerId,
          now,
          reservationHoldExpiresAt,
        });
        yield* enqueueReservationHoldCleanup({
          orderId: id,
          reservationHoldExpiresAt,
        });
        existingAttempt = yield* reservations.findById(id);
      }
    }
  }
  if (
    isHoldTransitionPending(existingAttempt) &&
    existingAttempt.reservationDetails.kind !== "table"
  ) {
    existingAttempt = yield* waitForPendingReservationTransition({
      reservations,
      reservationId: existingAttempt.id,
    });
  }

  if (
    existingAttempt &&
    isUnconfirmedNow(existingAttempt) &&
    !isAnotherAccountsReservation(
      existingAttempt,
      request.draft.authorAccountId
    )
  ) {
    return yield* settleUnconfirmedHold({
      reservations,
      reservation: existingAttempt,
      reservationHoldExpiresAt: request.draft.reservationHoldExpiresAt,
      ...(request.entryPack && { entryPack: request.entryPack }),
    });
  }
  if (
    isHoldTransitionPending(existingAttempt) &&
    !isUnconfirmedNow(existingAttempt)
  ) {
    return yield* new CheckoutAttemptUnavailableError({
      reservation: existingAttempt,
      stillInProgress: true,
    });
  }
  return existingAttempt;
});

/**
 * Resumes the attempt's own reservation, rotates past it, or refuses it. One
 * read of the row decides: an unpaid hold and a payment that started or
 * finished since it was made both stay with the attempt, so a payment that
 * moves on meanwhile never leads to a second booking.
 */
const continueExistingAttempt = Effect.fnUntraced(function* (
  input: Parameters<typeof leaveReservationSession>[0]
) {
  const { checkoutSessionId, reservation: existingAttempt } = input;
  if (existingAttempt.holdOutcome === "creation_expired") {
    return yield* new CheckoutAttemptUnavailableError({
      reservation: existingAttempt,
    });
  }
  if (
    existingAttempt.reservationState === "draft" ||
    isReusableSubmissionReservation(existingAttempt)
  ) {
    return {
      kind: "prepared",
      checkoutSessionId,
      reservationDraft: existingAttempt,
    } satisfies ReservationDraftStep;
  }

  // The attempt's own reservation ended, so the request has a later one or
  // needs its next attempt.
  if (input.author.agentSelectionKey) {
    return yield* new AgentRequestMovedOnError({
      reservation: existingAttempt,
    });
  }

  const { authorAccountId } = input.author;
  if (
    authorAccountId !== null &&
    existingAttempt.authorAccountId === authorAccountId &&
    (isAwaitingPayment(existingAttempt) || isPaidBooking(existingAttempt))
  ) {
    return yield* toCheckoutAttemptBookedError(existingAttempt);
  }

  if (!findSupersedableHold(existingAttempt)) {
    return yield* leaveReservationSession(input);
  }

  return yield* new CheckoutAttemptUnavailableError({
    reservation: existingAttempt,
  });
});

/** Waits out the session's in-flight reservation, then looks again. */
const awaitSessionReservation = Effect.fnUntraced(function* (
  reservations: IWorkspaceReservationRepository,
  checkoutSessionId: CheckoutSessionId,
  currentReservation: WorkspaceReservation
) {
  const settledReservation = yield* waitForPendingReservationTransition({
    reservations,
    reservationId: currentReservation.id,
  });
  if (
    isHoldTransitionPending(settledReservation) &&
    !isUnconfirmedNow(settledReservation)
  ) {
    return yield* new CheckoutAttemptUnavailableError({
      reservation: settledReservation,
      stillInProgress: true,
    });
  }
  return { kind: "retry", checkoutSessionId } satisfies ReservationDraftStep;
});

/**
 * Cancels the session's current hold and creates the attempt's draft in its
 * place. A hold whose cancellation fails is left to its own session, and the
 * attempt moves to a rotated one.
 */
const supersedeSessionReservation = Effect.fnUntraced(function* (input: {
  readonly services: ReservationDraftServices;
  readonly request: ReservationDraftRequest;
  readonly checkoutSessionId: CheckoutSessionId;
  readonly currentReservation: WorkspaceReservation;
  readonly checkoutSessionKey: CheckoutSessionKeys["current"];
  readonly checkoutAttemptKey: CheckoutAttemptKeys["current"];
}) {
  const { reservations, availability } = input.services;
  const { checkoutSessionId, request } = input;
  yield* request.teamTableCapacity?.assertCanDisplace?.(
    input.currentReservation
  ) ?? Effect.void;
  const claimed = yield* reservations.claimSupersessionCancellation(
    input.currentReservation.id
  );
  if (!claimed) {
    return { kind: "retry", checkoutSessionId } satisfies ReservationDraftStep;
  }

  const dotyposReservationId = claimed.dotyposReservationId;
  if (!dotyposReservationId) {
    return yield* new CheckoutAttemptUnavailableError({
      reservation: claimed,
    });
  }

  const cancelled = yield* cancelSupersededHold({
    reservationId: claimed.id,
    claimedAt: claimed.updatedAt,
    dotyposReservationId,
  });
  if (!cancelled) {
    return yield* leaveReservationSession({
      checkoutSessionId,
      checkoutAttemptId: request.checkoutAttemptId,
      reservation: (yield* reservations.findById(claimed.id)) ?? claimed,
      author: request.draft,
    });
  }

  yield* Ref.set(request.releasedEarlier, true);

  const cancelledAt = Temporal.Now.instant();
  return yield* availability
    .ensureAvailable(request.reservation, { allowPassDayMove: true })
    .pipe(
      Effect.andThen(
        reservations.completeSupersessionAndCreateDraft({
          cancelledReservationId: claimed.id,
          cancelledAt,
          replacement: {
            ...request.draft,
            checkoutSessionKey: input.checkoutSessionKey,
            checkoutAttemptKey: input.checkoutAttemptKey,
          },
        })
      ),
      Effect.map(
        (reservationDraft) =>
          ({
            kind: "prepared",
            checkoutSessionId,
            reservationDraft,
          }) satisfies ReservationDraftStep
      ),
      Effect.tapError(() =>
        reservations
          .markCancelled({
            id: claimed.id,
            claimedAt: claimed.updatedAt,
            cancelledAt,
          })
          .pipe(Effect.ignore)
      )
    );
});

/**
 * Settles the session's current reservation: replaces a draft without a
 * hold, waits out one in flight, rotates past one the submission may not
 * supersede, or supersedes it.
 */
const resolveSessionReservation = Effect.fnUntraced(function* (input: {
  readonly services: ReservationDraftServices;
  readonly request: ReservationDraftRequest;
  readonly checkoutSessionId: CheckoutSessionId;
  readonly currentReservation: WorkspaceReservation;
  readonly checkoutSessionKey: CheckoutSessionKeys["current"];
  readonly checkoutAttemptKey: CheckoutAttemptKeys["current"];
}) {
  const { checkoutSessionId, currentReservation, request } = input;
  const action = getSessionReservationAction(
    currentReservation,
    request.draft.authorAccountId
  );
  // Nothing is held for a draft, so there is nothing to wait for: a request
  // that hasn't started its hold yet can't start it once this one wins.
  if (action === "replace") {
    yield* input.services.reservations.replaceDraft(currentReservation.id);
    return { kind: "retry", checkoutSessionId } satisfies ReservationDraftStep;
  }

  if (action === "wait") {
    if (input.request.reservation.kind === "table")
      return yield* new CheckoutAttemptUnavailableError({
        reservation: currentReservation,
      });
    return yield* awaitSessionReservation(
      input.services.reservations,
      checkoutSessionId,
      currentReservation
    );
  }

  // A found booking becomes the session's hold, which the next pass
  // supersedes. A Team Table submission leaves the lookup to hold cleanup.
  if (action === "adopt" && !isReplaced(currentReservation)) {
    if (request.reservation.kind === "table") {
      yield* input.services.reservations.replaceHoldCreation({
        id: currentReservation.id,
        attemptedAt: currentReservation.updatedAt,
      });
    } else {
      yield* settleUnconfirmedHold({
        reservations: input.services.reservations,
        reservation: currentReservation,
        reservationHoldExpiresAt: request.draft.reservationHoldExpiresAt,
      });
    }
    return { kind: "retry", checkoutSessionId } satisfies ReservationDraftStep;
  }

  if (action === "adopt" || action === "rotate") {
    yield* Effect.logInfo(
      "Checkout session rotated before reservation creation",
      {
        previousReservationId: currentReservation.id,
        previousReservationState: currentReservation.reservationState,
        previousPaymentState: currentReservation.paymentState,
      }
    );
    return yield* leaveReservationSession({
      checkoutSessionId,
      checkoutAttemptId: request.checkoutAttemptId,
      reservation: currentReservation,
      author: request.draft,
    });
  }

  // The session's hold may be one another call of this agent request made
  // meanwhile, which this one has to reuse.
  const { agentSelectionKey, agentFollowsReservationId } = request.draft;
  if (agentSelectionKey) {
    const [latest] =
      yield* input.services.reservations.findLatestByAgentSelectionKey({
        authorAccountId: request.draft.authorAccountId,
        agentSelectionKey,
      });
    if (latest && latest.id !== agentFollowsReservationId)
      return yield* new AgentRequestMovedOnError({ reservation: latest });
  }

  return yield* supersedeSessionReservation(input);
});

/** Creates the attempt's draft in a session with no current reservation. */
const createSessionDraft = Effect.fnUntraced(function* (input: {
  readonly services: ReservationDraftServices;
  readonly request: ReservationDraftRequest;
  readonly checkoutSessionId: CheckoutSessionId;
  readonly checkoutSessionKeys: CheckoutSessionKeys;
  readonly checkoutAttemptKeys: CheckoutAttemptKeys;
  readonly checkoutSessionKey: CheckoutSessionKeys["current"];
}) {
  const { reservations, availability } = input.services;
  const { checkoutSessionId, checkoutAttemptKeys, request } = input;
  yield* availability.ensureAvailable(request.reservation, {
    allowPassDayMove: true,
  });
  const reservationDraft = yield* reservations.createDraft({
    ...request.draft,
    checkoutSessionKey: input.checkoutSessionKey,
    checkoutAttemptKey: checkoutAttemptKeys.current,
    checkoutSessionLockKey: deriveCheckoutSessionLockKey(checkoutSessionId),
    acceptedCheckoutSessionKeys: input.checkoutSessionKeys.accepted,
    acceptedCheckoutAttemptKeys: checkoutAttemptKeys.accepted,
  });
  // Another worker may have created this attempt under a different
  // active key or lookup-key format; any other row is the session's
  // current reservation.
  if (
    !checkoutAttemptKeys.accepted.includes(reservationDraft.checkoutAttemptKey)
  ) {
    return { kind: "retry", checkoutSessionId } satisfies ReservationDraftStep;
  }

  return {
    kind: "prepared",
    checkoutSessionId,
    reservationDraft,
  } satisfies ReservationDraftStep;
});

/**
 * Releases the customer's unpaid holds of the same visit before it is booked
 * again. The session's own hold is superseded with its replacement instead.
 */
const releaseOwnUnpaidHolds = Effect.fnUntraced(function* (
  request: ReservationDraftRequest,
  sessionReservationId: WorkspaceReservationId | undefined
) {
  const { draft, releasedEarlier, teamTableCapacity: capacity } = request;
  const holds = yield* findReplaceableOwnHolds({
    author: draft.authorAccountId,
    customer: draft.dotyposCustomerId,
    ownBookingChoice: request.ownBookingChoice,
    reservation: request.reservation,
  });
  yield* releaseReplacedHolds({
    holds: holds.filter(({ id }) => id !== sessionReservationId),
    reason: "checkout_repeated",
    capacity,
    releasedEarlier,
  });
});

/**
 * One pass over a checkout session: resumes the attempt's own reservation,
 * settles the session's current one, or drafts the attempt.
 */
const prepareDraftInSession = Effect.fnUntraced(function* (
  services: ReservationDraftServices,
  request: ReservationDraftRequest,
  checkoutSessionId: CheckoutSessionId
) {
  const { reservations } = services;
  const checkoutAttemptKeys = yield* getDraftAttemptKeys(
    request,
    checkoutSessionId
  );

  const existingAttempt = yield* findSettledAttemptReservation(
    reservations,
    checkoutAttemptKeys,
    request
  );
  if (existingAttempt) {
    return yield* continueExistingAttempt({
      checkoutSessionId,
      checkoutAttemptId: request.checkoutAttemptId,
      reservation: existingAttempt,
      author: request.draft,
    });
  }

  const {
    sessionKeys: checkoutSessionKeys,
    sessionKey: checkoutSessionKey,
    current: currentReservation,
  } = yield* readCurrentDraftSession(
    reservations,
    checkoutSessionId,
    request.draft
  );
  if (currentReservation) {
    yield* refuseEditDuringPayment(currentReservation, {
      author: request.draft,
      ownBookingChoice: request.ownBookingChoice,
    });
  }
  // Only a pass that books here replaces other holds: a rotated one leaves
  // them to the session it goes on in, which supersedes its own.
  if (
    !currentReservation ||
    getSessionReservationAction(
      currentReservation,
      request.draft.authorAccountId
    ) === "supersede"
  ) {
    yield* releaseOwnUnpaidHolds(request, currentReservation?.id);
  }
  if (currentReservation) {
    return yield* resolveSessionReservation({
      services,
      request,
      checkoutSessionId,
      currentReservation,
      checkoutSessionKey,
      checkoutAttemptKey: checkoutAttemptKeys.current,
    });
  }

  return yield* createSessionDraft({
    services,
    request,
    checkoutSessionId,
    checkoutSessionKeys,
    checkoutAttemptKeys,
    checkoutSessionKey,
  });
});

const prepareReservationDraft = Effect.fn(
  "preparePayState.prepareReservationDraft"
)(function* (input: ReservationDraftRequest) {
  const services: ReservationDraftServices = {
    reservations: yield* WorkspaceReservationRepository,
    availability: yield* WorkspaceAvailabilityService,
  };
  const walk = makeSessionWalk(input.checkoutSessionId);

  while (true) {
    const step = yield* prepareDraftInSession(services, input, walk.current());
    if (step.kind === "prepared") {
      return {
        checkoutSessionId: step.checkoutSessionId,
        reservationDraft: step.reservationDraft,
      };
    }
    yield* walk.follow(step);
  }
});

/**
 * The booking instant of an agent's hold. An agent hold lasts one Pay-state
 * lifetime from it and its Pay state is issued as of it, so a repeated
 * request rebuilds the same Pay link, which never outlives the hold. Null for
 * a reservation without a hold deadline.
 */
export const getAgentHoldBookedAt = (reservation: WorkspaceReservation) =>
  reservation.reservationHoldExpiresAt?.subtract({
    milliseconds: reservationHoldTtlMilliseconds,
  }) ?? null;

/**
 * Cancels the agent client's holds outside its own session before a request
 * starts a new attempt. The agent session's current hold is superseded as
 * usual, but once that session's reservation can't be superseded, such as a
 * paid one, every new request rotates into a fresh session, which would leave
 * the client's previous hold open beside the new one. Only a hold
 * `reservation-supersession.ts` lets go is cancelled, never another client's
 * or another account's.
 */
type AgentHoldScope = {
  readonly authorAccountId: CustomerAccountId;
  readonly agentClientId: CustomerAgentClientId;
  /** The session the request continues in, which replaces its own hold. */
  readonly checkoutSessionId: CheckoutSessionId;
  readonly selectionKey: AgentSelectionKey;
  /** The request's reservation the new attempt comes after. */
  readonly followsReservationId: WorkspaceReservationId | null;
};

const findRotatedAgentHolds = Effect.fnUntraced(function* (
  input: AgentHoldScope
) {
  const reservations = yield* WorkspaceReservationRepository;
  const ownSessionKeys = yield* deriveCheckoutSessionKeys(
    input.checkoutSessionId
  );
  const holds = yield* reservations.findSupersedableByAgentClient({
    authorAccountId: input.authorAccountId,
    agentClientId: input.agentClientId,
  });
  return holds.filter(
    (hold) =>
      (!hold.checkoutSessionKey ||
        !ownSessionKeys.accepted.includes(hold.checkoutSessionKey)) &&
      // Another call of this request may have made its next hold meanwhile.
      (hold.agentSelectionKey !== input.selectionKey ||
        hold.id === input.followsReservationId)
  );
});

const supersedeRotatedAgentHolds = Effect.fn(
  "preparePayState.supersedeRotatedAgentHolds"
)(function* (
  input: AgentHoldScope,
  release: ReleaseRecord,
  capacity?: TeamTableBookingCapacity
) {
  yield* releaseReplacedHolds({
    ...release,
    holds: yield* findRotatedAgentHolds(input),
    reason: "agent_rotated",
    capacity,
  });
});

/** Releases unpaid holds outside the request's session that it replaces. */
const releaseReplacedHolds = Effect.fn("preparePayState.releaseReplacedHolds")(
  function* ({
    holds,
    reason,
    capacity,
    releasedEarlier,
  }: ReleaseRecord & {
    readonly holds: readonly WorkspaceReservation[];
    readonly reason: "agent_rotated" | "checkout_repeated";
    readonly capacity: TeamTableBookingCapacity | undefined;
  }) {
    const unpaidHoldRelease = yield* UnpaidHoldRelease;
    yield* Effect.forEach(
      holds,
      Effect.fn(function* (hold) {
        yield* capacity?.assertCanDisplace?.(hold) ?? Effect.void;
        const dotyposReleaseFailed = (cause: DotyposWriteFailure) =>
          Effect.logError("Checkout supersession Dotypos cancellation failed", {
            reservationId: hold.id,
            dotyposReservationId: hold.dotyposReservationId,
            cause,
          });
        // A hold Dotypos refused or failed to cancel is left to its own
        // lifecycle, marked `cancellation_failed`.
        const released = yield* unpaidHoldRelease
          .release({ reason, reservationId: hold.id })
          .pipe(
            Effect.catchTags({
              DotyposUnavailable: dotyposReleaseFailed,
              DotyposRejected: dotyposReleaseFailed,
              DotyposUncertain: dotyposReleaseFailed,
            })
          );
        if (Predicate.hasProperty(released, "refused")) {
          yield* Effect.logError(
            "Checkout supersession refused to cancel a non-pending Dotypos reservation",
            {
              reservationId: hold.id,
              dotyposReservationId: hold.dotyposReservationId,
              status: released.refused,
            }
          );
        }
        if (Predicate.hasProperty(released, "released")) {
          yield* Ref.set(releasedEarlier, true);
          yield* Effect.logInfo("Replaced hold outside the session released", {
            reservationId: hold.id,
            reason,
          });
        }
      }),
      { discard: true }
    );
  },
  Effect.provide(UnpaidHoldRelease.Default)
);

type AgentCheckout =
  | {
      readonly kind: "attempt";
      readonly checkoutSessionId: CheckoutSessionId;
      readonly checkoutAttemptId: CheckoutAttemptId;
      readonly supersedeRotated?: true;
      /** The agent request's reservation the attempt comes after. */
      readonly followsReservationId: WorkspaceReservationId | null;
    }
  | {
      readonly kind: "payment_pending";
      readonly checkoutSessionId: CheckoutSessionId;
      readonly reservation: WorkspaceReservation;
    };

/** Whether a stored lookup key is one of the keys a request accepts. */
const isAcceptedLookupKey = <Key extends string>(
  key: Key | null,
  acceptedKeys: readonly Key[]
) => Boolean(key && acceptedKeys.includes(key));

/** An agent's latest reservation once no hold transition is in flight. */
const settleLatestAgentReservation = (
  reservations: IWorkspaceReservationRepository,
  latestFound: WorkspaceReservation
) =>
  isHoldTransitionPending(latestFound)
    ? waitForPendingReservationTransition({
        reservations,
        reservationId: latestFound.id,
      }).pipe(Effect.map((settled) => settled ?? latestFound))
    : Effect.succeed(latestFound);

/**
 * Keeps an agent booking whose payment is pending: a repeat neither holds
 * again nor cancels. The Pay link resumes the payment until it expires, at
 * the whole second its sealed state carries; after that the repeat is
 * refused.
 */
const keepPendingAgentPayment = (
  reservation: WorkspaceReservation,
  checkoutSessionId: CheckoutSessionId
) => {
  const holdBookedAt = getAgentHoldBookedAt(reservation);
  if (
    !holdBookedAt ||
    Math.floor(
      (holdBookedAt.epochMilliseconds + reservationHoldTtlMilliseconds) / 1000
    ) *
      1000 <=
      Temporal.Now.instant().epochMilliseconds
  ) {
    return Effect.fail(
      new AgentBookingPaymentInProgressError({ reservationId: reservation.id })
    );
  }
  return Effect.succeed({
    kind: "payment_pending",
    checkoutSessionId,
    reservation,
  } satisfies AgentCheckout);
};

/** A reservation the agent request's checkout may still resume. */
const isOpenAgentReservation = (reservation: WorkspaceReservation) =>
  reservation.reservationState === "draft" ||
  isHoldTransitionPending(reservation) ||
  isReusableSubmissionReservation(reservation);

/**
 * Where an agent booking request continues. The request's latest reservation
 * decides:
 * - An open one (a draft, an in-flight transition, or a live unpaid hold)
 *   continues under the session and attempt that created it, so the
 *   checkout's idempotency reuses it.
 * - One waiting for payment is kept as it is; once its Pay link expired the
 *   request is refused.
 * - Any other ended, and the request starts its next attempt in the agent's
 *   session, which supersedes or rotates past the session's current
 *   reservation as usual. Before it does, the client's holds in rotated
 *   sessions are cancelled, so a new selection replaces the previous hold
 *   even after the agent session holds a paid reservation.
 * An open reservation whose attempt no longer matches, such as after the
 * customer edited the profile, counts as ended when the agent session holds
 * it, and is refused until it ends when it sits in a rotated session.
 */
const resolveAgentCheckout = Effect.fn("preparePayState.resolveAgentCheckout")(
  function* (input: {
    readonly selectionKey: AgentSelectionKey;
    readonly clientId: CustomerAgentClientId;
    readonly authorAccountId: CustomerAccountId;
    readonly checkoutSessionId: CheckoutSessionId;
    readonly reservation: NormalizedReservationOrder;
    readonly bookedAt: Temporal.Instant;
    readonly entryPack: EntryPackRedemption | undefined;
  }) {
    const reservations = yield* WorkspaceReservationRepository;
    const [latestFound, previous] =
      yield* reservations.findLatestByAgentSelectionKey({
        authorAccountId: input.authorAccountId,
        agentSelectionKey: input.selectionKey,
      });
    const startNextAttempt = (latest?: WorkspaceReservation) =>
      Effect.succeed({
        kind: "attempt",
        checkoutSessionId: input.checkoutSessionId,
        checkoutAttemptId: deriveAgentCheckoutAttemptId(
          input.selectionKey,
          latest?.id
        ),
        supersedeRotated: true,
        followsReservationId: latest?.id ?? null,
      } satisfies AgentCheckout);
    if (!latestFound) return yield* startNextAttempt();

    const settled =
      input.reservation.kind === "table"
        ? latestFound
        : yield* settleLatestAgentReservation(reservations, latestFound);
    const latest = isUnconfirmedNow(settled)
      ? yield* settleUnconfirmedHold({
          reservations,
          reservation: settled,
          reservationHoldExpiresAt: getReservationHoldExpiresAt(input.bookedAt),
          ...(input.entryPack && { entryPack: input.entryPack }),
        })
      : settled;
    // Replaced: the repeat is a new attempt, which hold preparation
    // moves past the unconfirmed reservation.
    if (isUnconfirmedNow(latest)) return yield* startNextAttempt(latest);
    const checkoutAttemptId = deriveAgentCheckoutAttemptId(
      input.selectionKey,
      previous?.id
    );
    const agentSessionKeys = yield* deriveCheckoutSessionKeys(
      input.checkoutSessionId
    );
    const inAgentSession = isAcceptedLookupKey(
      latest.checkoutSessionKey,
      agentSessionKeys.accepted
    );
    const checkoutSessionId = inAgentSession
      ? input.checkoutSessionId
      : promoteCheckoutAttemptToSessionId(checkoutAttemptId);

    if (isAwaitingPayment(latest)) {
      return yield* keepPendingAgentPayment(latest, checkoutSessionId);
    }

    if (!isOpenAgentReservation(latest)) return yield* startNextAttempt(latest);

    const attemptKeys = yield* deriveCheckoutAttemptKeys({
      checkoutSessionId,
      checkoutAttemptId,
      reservation: input.reservation,
      ...(input.entryPack && { entryPackId: input.entryPack.passId }),
    });
    if (isAcceptedLookupKey(latest.checkoutAttemptKey, attemptKeys.accepted)) {
      return {
        kind: "attempt",
        checkoutSessionId,
        checkoutAttemptId,
        // The client may have booked another selection since it left a draft
        // or a booking whose reply was lost.
        supersedeRotated:
          latest.reservationState === "draft" || isUnconfirmedNow(settled)
            ? true
            : undefined,
        followsReservationId: previous?.id ?? null,
      } satisfies AgentCheckout;
    }
    // Nothing is held for a draft, so it doesn't hold its request up. Once it
    // is claimed instead, it is a hold like any other.
    if (!inAgentSession && latest.reservationState === "draft") {
      yield* reservations.replaceDraft(latest.id);
      const replaced = yield* reservations.findById(latest.id);
      if (replaced?.reservationState === "hold_expired")
        return yield* startNextAttempt(replaced);
    }
    // The agent session's current reservation is superseded as usual, but a
    // hold in a rotated session would only be left behind beside a new one.
    if (!inAgentSession) {
      return yield* new CheckoutAttemptUnavailableError({
        reservation: latest,
      });
    }
    return yield* startNextAttempt(latest);
  }
);
