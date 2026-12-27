import {
  type DotyposReservationId,
  type DotyposService,
  getCustomerDisplayName,
} from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { isCustomerAccountRefusal } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  getReservationAccessDays,
  type ReservationAccessDays,
} from "@deskohub/workspace-domain/features/reservation/reservation-access-days";
import { getAccessCodeShownFrom } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import type { ReservationAccessToken } from "@deskohub/workspace-rpc";
import { Effect, Option, Predicate, Schema } from "effect";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";
import type { IWorkspaceCheckoutAccessCodeService } from "../../checkout/backend/access-code.service";
import {
  logIssuanceFailure,
  ReservationAccessIssuanceError,
} from "../../reservation-access/backend/reservation-access.service";
import { getAssignedTableName } from "./assigned-table-name";
import { decodeBookedReservation } from "./booked-reservation";
import type { HeldReservationLink } from "./held-reservation-link";
import { openReservationInvitationCookie } from "./reservation-invitation-capability";
import type { ReservationRecord } from "./reservation-record";
import type { WorkspaceReservation } from "./workspace-reservation-lookup";

export type ReservationViewer = "customer" | "invitee";

/** What the page shows of a reservation whose code the viewer may see. */
type GrantedReservationAccess = {
  readonly accessStartsAt: Temporal.Instant;
  readonly accessEndsAt: Temporal.Instant;
  /**
   * The Prague days the code works on, first and last inclusive, when
   * access spans whole days (an office): show these dates alone.
   */
  readonly accessDays?: ReservationAccessDays;
  readonly teamTable?: { readonly name?: string };
  /** Whom the page shows itself to; an invitee gets the guest view. */
  readonly viewer: ReservationViewer;
  /**
   * Who booked the order, for an invitee's "Booked by" row; null when
   * the name can't be read. Absent for the customer.
   */
  readonly bookedBy?: { readonly name: string | null };
};

export type ReservationAccessViewModel =
  | (GrantedReservationAccess & {
      readonly state: "available";
      readonly code: string;
    })
  /** Before the day access starts: when the code will show, never the code. */
  | (GrantedReservationAccess & {
      readonly state: "upcoming";
      readonly codeShownFrom: Temporal.Instant;
    })
  | {
      readonly state: "invalid_link";
      /** The visitor's access ran out: the link in their email still works. */
      readonly reopenLink?: true;
    }
  | {
      readonly state: "unavailable";
      readonly reason: ReservationAccessUnavailableReason;
      readonly viewer?: "invitee";
      readonly teamTable?: { readonly name?: string };
    };

/**
 * Why a code can't be shown: the reservation's state doesn't grant one (not
 * paid or confirmed, or issuance refuses it, such as once it ended), or a
 * lookup it needs failed and a later try may succeed.
 */
type ReservationAccessUnavailableReason = "reservation-state" | "lookup-failed";

/** Who asks for an order's code, as `ReservationAuthorizationService` reads them. */
export type ReservationAccessRequest = {
  readonly orderId: WorkspaceReservationId;
  readonly locale: Locale;
  readonly accessCookie?: string;
  readonly accessToken?: ReservationAccessToken;
  /** The cookie an invited person's link was exchanged for. */
  readonly invitationCookie?: string;
  /** What a cookie older than a day counts for. */
  readonly heldLink?: HeldReservationLink;
};

/** The provider fields that decide whether a reservation's code is shown. */
type ProviderReservationFacts = Pick<
  ReservationRecord,
  "id" | "status" | "startDate" | "endDate" | "seats" | "_tableId"
>;

export interface IReservationAccessService {
  readonly getAccess: (
    input: ReservationAccessRequest
  ) => Effect.Effect<ReservationAccessViewModel>;
  /**
   * `getAccess` for an order whose Dotypos reservation the caller has just
   * read live, such as the account history: the same checks and issuance,
   * without reading Dotypos again. Never pass a shared snapshot, which can
   * predate a cancellation.
   */
  readonly getAccessWithLiveRecord: (
    input: ReservationAccessRequest & {
      readonly record: ProviderReservationFacts;
    }
  ) => Effect.Effect<ReservationAccessViewModel>;
}

const invalidLinkAccess: ReservationAccessViewModel = { state: "invalid_link" };
const reopenLinkAccess: ReservationAccessViewModel = {
  state: "invalid_link",
  reopenLink: true,
};
const unavailableAccess = (
  reason: ReservationAccessUnavailableReason,
  viewer: ReservationViewer,
  isTeamTable = false
): ReservationAccessViewModel => ({
  state: "unavailable",
  reason,
  ...(viewer === "invitee" && { viewer }),
  ...(isTeamTable && { teamTable: {} }),
});

/**
 * Bounds the live Dotypos lookup, including its retries, well inside the
 * access route's 30-second `maxDuration`, so a slow Dotypos still lets the
 * page render its unavailable state. Matches the status page's cap.
 */
const providerLookupDeadline = "8 seconds";

const logLookupFailure = <E>(failure: E) =>
  logUnavailableFailure("lookup-failed", failure);

/** The account's own refusal, or the authorization service's error over it. */
const isAccountRefusal = <E>(error: E) =>
  isCustomerAccountRefusal(error) ||
  (Predicate.hasProperty(error, "cause") &&
    isCustomerAccountRefusal(error.cause));

export const makeReservationAccessReader = <
  LookupR,
  LookupE,
  AuthorizationR,
  AuthorizationE,
>(input: {
  readonly findById: (
    id: WorkspaceReservationId
  ) => Effect.Effect<WorkspaceReservation | null, LookupE, LookupR>;
  /** Whether the customer withdrew, while the row may still be confirmed. */
  readonly isWithdrawn: (
    id: WorkspaceReservationId
  ) => Effect.Effect<boolean, LookupE, LookupR>;
  readonly authorizeViewer: (
    input: ReservationAccessRequest
  ) => Effect.Effect<
    Option.Option<ReservationViewer>,
    AuthorizationE,
    AuthorizationR
  >;
  readonly dotypos: typeof DotyposService.Service;
  readonly accessCodes: IWorkspaceCheckoutAccessCodeService;
}) => {
  const { findById, isWithdrawn, authorizeViewer, dotypos, accessCodes } =
    input;

  const annotateRequest = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    input: ReservationAccessRequest
  ) =>
    effect.pipe(
      Effect.annotateLogs({
        orderId: input.orderId,
        locale: input.locale,
        hasAccessCookie: input.accessCookie !== undefined,
        hasAccessToken: input.accessToken !== undefined,
      })
    );

  /** Whom the request's session or links show the code to. */
  const findViewer = (
    input: ReservationAccessRequest,
    heldLink: HeldReservationLink
  ) =>
    authorizeViewer({ ...input, heldLink }).pipe(
      Effect.tapError((error) =>
        isAccountRefusal(error)
          ? Effect.void
          : logUnavailableFailure("lookup-failed", error)
      ),
      Effect.orElseSucceed(() => "failed" as const)
    );

  /**
   * An invitation that opens but shows nothing is a removed guest's, whose
   * link is over. Anyone else gets back in with the link in their email.
   */
  const refuseVisitor = Effect.fnUntraced(function* ({
    invitationCookie,
    orderId,
  }: ReservationAccessRequest) {
    const isRemovedGuest =
      invitationCookie !== undefined &&
      (yield* openReservationInvitationCookie(
        { value: invitationCookie, orderId },
        { held: true }
      ).pipe(Effect.isSuccess));
    return isRemovedGuest ? invalidLinkAccess : reopenLinkAccess;
  });

  /**
   * The order's local row, when the requester may see its code and the order
   * is paid, confirmed, placed in Dotypos and not withdrawn from; otherwise
   * the answer.
   */
  const findGrantedReservation = Effect.fn(function* (
    input: ReservationAccessRequest
  ) {
    const viewer = yield* findViewer(input, "accept");
    if (viewer === "failed")
      return unavailableAccess("lookup-failed", "customer");
    if (Option.isNone(viewer)) return yield* refuseVisitor(input);

    const reservation = yield* findById(input.orderId).pipe(
      Effect.map((found) => found ?? "missing"),
      Effect.tapError(logLookupFailure),
      Effect.orElseSucceed(() => "failed" as const)
    );
    if (reservation === "failed")
      return unavailableAccess("lookup-failed", viewer.value);
    if (
      reservation === "missing" ||
      reservation.paymentState !== "paid" ||
      reservation.reservationState !== "confirmed" ||
      !reservation.dotyposReservationId
    ) {
      return unavailableAccess(
        "reservation-state",
        viewer.value,
        reservation !== "missing" &&
          reservation.reservationDetails.kind === "table"
      );
    }
    const isTeamTable = reservation.reservationDetails.kind === "table";
    const withdrawn = yield* isWithdrawn(reservation.id).pipe(
      Effect.tapError(logLookupFailure),
      Effect.orElseSucceed(() => "failed" as const)
    );
    if (withdrawn !== false) {
      return unavailableAccess(
        withdrawn === "failed" ? "lookup-failed" : "reservation-state",
        viewer.value,
        isTeamTable
      );
    }
    return {
      state: "granted" as const,
      reservation,
      dotyposReservationId: reservation.dotyposReservationId,
      viewer: viewer.value,
      request: input,
    };
  });

  /**
   * The code of a granted order whose Dotypos reservation reads `record`, or
   * when it will show: every surface reads codes here, so none shows one
   * before the day access starts.
   */
  const resolveCode = Effect.fn(function* ({
    reservation,
    dotyposReservationId,
    record,
    viewer,
    request,
  }: {
    readonly reservation: WorkspaceReservation;
    readonly dotyposReservationId: DotyposReservationId;
    readonly record: ProviderReservationFacts | undefined;
    readonly viewer: ReservationViewer;
    readonly request: ReservationAccessRequest;
  }) {
    const isTeamTable = reservation.reservationDetails.kind === "table";
    if (record?.status !== "CONFIRMED") {
      return unavailableAccess("reservation-state", viewer, isTeamTable);
    }

    const { occupiedInterval } = decodeBookedReservation(
      record,
      reservation.reservationDetails
    );
    if (Option.isNone(occupiedInterval)) {
      yield* Effect.logError("Reservation access timing is invalid");
      return unavailableAccess("lookup-failed", viewer, isTeamTable);
    }
    const { startsAt: reservedFrom, endsAt: reservedUntil } =
      occupiedInterval.value;

    // A link opened more than a day ago counts until the live booking ends.
    const now = yield* currentInstant;
    if (
      Temporal.Instant.compare(now, reservedUntil) >= 0 &&
      (request.accessCookie !== undefined ||
        request.invitationCookie !== undefined)
    ) {
      const stillViewer = yield* findViewer(request, "refuse");
      if (stillViewer === "failed")
        return unavailableAccess("lookup-failed", viewer, isTeamTable);
      if (Option.isNone(stillViewer)) return reopenLinkAccess;
    }

    const bookedBy =
      viewer === "invitee"
        ? { name: yield* readBookerName(reservation.dotyposCustomerId) }
        : undefined;

    const codeShownFrom = getAccessCodeShownFrom(reservedFrom);
    if (Temporal.Instant.compare(now, codeShownFrom) < 0) {
      const access = {
        accessStartsAt: reservedFrom,
        accessEndsAt: reservedUntil,
      };
      const accessDays = isTeamTable
        ? undefined
        : getReservationAccessDays(access);
      return {
        state: "upcoming",
        codeShownFrom,
        ...access,
        ...(accessDays && { accessDays }),
        ...(isTeamTable && { teamTable: {} }),
        viewer,
        ...(bookedBy && { bookedBy }),
      } satisfies ReservationAccessViewModel;
    }

    return yield* accessCodes
      .resolveCustomerAccessCode({
        reservationId: reservation.id,
        dotyposReservationId,
        reservedFrom,
        reservedUntil,
      })
      .pipe(
        Effect.flatMap((access) =>
          Schema.decodeUnknownEffect(Schema.NonEmptyString)(access.code).pipe(
            Effect.map((code): ReservationAccessViewModel => {
              const accessDays = isTeamTable
                ? undefined
                : getReservationAccessDays(access);
              return {
                state: "available",
                code,
                accessStartsAt: access.accessStartsAt,
                accessEndsAt: access.accessEndsAt,
                ...(accessDays && { accessDays }),
                ...(isTeamTable && { teamTable: {} }),
                viewer,
                ...(bookedBy && { bookedBy }),
              };
            })
          )
        ),
        Effect.tapError((failure) =>
          failure instanceof ReservationAccessIssuanceError
            ? logIssuanceFailure("lookup-failed", failure)
            : logLookupFailure(failure)
        ),
        Effect.catch((failure) =>
          Effect.succeed(
            unavailableAccess(
              failure instanceof ReservationAccessIssuanceError &&
                failure.refusal
                ? "reservation-state"
                : "lookup-failed",
              viewer,
              isTeamTable
            )
          )
        )
      );
  });

  /** The booker's display name, for an invitee; null when unreadable. */
  const readBookerName = (
    customerId: WorkspaceReservation["dotyposCustomerId"]
  ) =>
    dotypos.getCustomer(customerId).pipe(
      Effect.map((found) =>
        Option.getOrNull(
          Option.flatMapNullishOr(found, (customer) =>
            getCustomerDisplayName(customer)
          )
        )
      ),
      Effect.timeout(providerLookupDeadline),
      Effect.tapError((cause) =>
        Effect.logWarning("Reservation access booker lookup failed", { cause })
      ),
      Effect.orElseSucceed(() => null)
    );

  const readProviderReservation = (id: DotyposReservationId) =>
    dotypos.getReservation(id).pipe(
      Effect.map((found) =>
        Option.getOrUndefined(Option.map(found, (read) => read.reservation))
      ),
      Effect.timeout(providerLookupDeadline),
      Effect.tapError(logLookupFailure),
      Effect.orElseSucceed(() => "failed" as const)
    );

  const getAccess = Effect.fn("ReservationAccessService.getAccess")(function* (
    input: ReservationAccessRequest
  ) {
    const granted = yield* findGrantedReservation(input);
    if (granted.state !== "granted") return granted;

    const record = yield* readProviderReservation(granted.dotyposReservationId);
    if (record === "failed")
      return unavailableAccess(
        "lookup-failed",
        granted.viewer,
        granted.reservation.reservationDetails.kind === "table"
      );

    const reservationDetails = granted.reservation.reservationDetails;
    const code = resolveCode({ ...granted, record });
    if (
      reservationDetails.kind !== "table" ||
      record?.status !== "CONFIRMED" ||
      !record._tableId
    ) {
      return yield* code;
    }

    const [access, tables] = yield* Effect.all(
      [
        code,
        dotypos.getTables().pipe(
          Effect.timeout(providerLookupDeadline),
          Effect.tapError((cause) =>
            Effect.logWarning("Reservation access tables lookup failed", {
              cause,
            })
          ),
          Effect.option
        ),
      ],
      { concurrency: 2 }
    );
    if (
      (access.state !== "available" && access.state !== "upcoming") ||
      Option.isNone(tables)
    )
      return access;

    const name = getAssignedTableName(record, tables.value);
    return name ? { ...access, teamTable: { name } } : access;
  }, annotateRequest);

  const getAccessWithLiveRecord = Effect.fn(
    "ReservationAccessService.getAccessWithLiveRecord"
  )(function* ({
    record,
    ...input
  }: ReservationAccessRequest & {
    readonly record: ProviderReservationFacts;
  }) {
    const granted = yield* findGrantedReservation(input);
    if (granted.state !== "granted") return granted;
    // A record of another reservation says nothing about this order's.
    if (record.id !== granted.dotyposReservationId) {
      return unavailableAccess(
        "lookup-failed",
        granted.viewer,
        granted.reservation.reservationDetails.kind === "table"
      );
    }

    return yield* resolveCode({ ...granted, record });
  }, annotateRequest);

  return {
    getAccess,
    getAccessWithLiveRecord,
  };
};
