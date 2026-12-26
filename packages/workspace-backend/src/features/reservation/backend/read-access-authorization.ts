import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  CustomerAccountAccessError,
  customerAccountUnavailable,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/invitee-email";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { Cause, Effect, Option, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { reservationInvitees } from "../../../db/schema";
import { logUnavailableFailure } from "../../../shared/answer-unavailable";
import type { CustomerAccountSession } from "../../account/auth/customer-account-session";
import { requireAccountActivity } from "../../account/backend/customer-account-activity";
import { CustomerAccountLinkRepository } from "../../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../../account/backend/customer-dotypos-adapter.service";
import {
  customerAccountLinkSteps,
  resolveHeldCustomerAccountLink,
} from "../../account/backend/held-customer-account-link";
import { ReservationInviteeEmailKeys } from "../../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { openHeldReservationLink } from "./held-reservation-link";
import { openReservationAccessCookie } from "./reservation-access-cookie";
import type {
  ReservationAccessRequest,
  ReservationViewer,
} from "./reservation-access-reader";
import { openReservationInvitationCookie } from "./reservation-invitation-capability";
import {
  findWorkspaceReservationByIdWithDatabase,
  isWorkspaceBookingRunningWithDatabase,
} from "./workspace-reservation-lookup";

export const makeReservationAccessAuthorization = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  const links = yield* CustomerAccountLinkRepository;
  const sections = yield* CustomerAccountSections;
  const dotypos = yield* CustomerDotyposAdapter;
  const reviews = yield* ReviewAccounts;
  const keys = yield* ReservationInviteeEmailKeys;
  const findById = (orderId: WorkspaceReservationId) =>
    findWorkspaceReservationByIdWithDatabase(orderId, db);

  const linkedCustomer = Effect.fnUntraced(function* (
    accountId: CustomerAccountId
  ) {
    const marker = yield* reviews.isReviewAccount(accountId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("Account review marker unavailable", {
              cause,
            }).pipe(Effect.as("unreadable" as const))
      )
    );
    if (marker === true) return undefined;
    return yield* sections
      .withActiveAccount(
        accountId,
        resolveHeldCustomerAccountLink(
          customerAccountLinkSteps(links, dotypos, sections, (id) =>
            // An existing link wins. Without one, guard before querying Dotypos.
            marker === "unreadable"
              ? Effect.succeed(true)
              : reviews.isReviewAccount(id)
          )
        )
      )
      .pipe(
        Effect.flatMap(({ account }) =>
          requireAccountActivity(links, account.accountId).pipe(
            Effect.as(account.dotyposCustomerId)
          )
        )
      );
  });

  const signedInInvitee = (
    orderId: WorkspaceReservationId,
    account: CustomerAccountSession,
    customerId: DotyposCustomerId | undefined
  ) =>
    db
      .select({ id: reservationInvitees.id })
      .from(reservationInvitees)
      .where(
        and(
          eq(reservationInvitees.workspaceReservationId, orderId),
          or(
            inArray(
              reservationInvitees.emailLookupKey,
              keys
                .digests(InviteeEmail.make(account.email.trim().toLowerCase()))
                .map(({ digest }) => digest)
            ),
            eq(reservationInvitees.customerAccountId, account.accountId),
            customerId === undefined
              ? undefined
              : eq(reservationInvitees.dotyposCustomerId, customerId)
          )
        )
      )
      .limit(1)
      .pipe(
        Effect.withTracerEnabled(false),
        Effect.mapError((cause) =>
          customerAccountUnavailable("account-link.read", cause)
        ),
        Effect.map((rows) => rows.length > 0)
      );

  return (
    requireActive: Effect.Effect<
      CustomerAccountSession,
      CustomerAccountAccessError
    >
  ) =>
    Effect.fnUntraced(function* (input: ReservationAccessRequest) {
      const { orderId, accessCookie, invitationCookie, heldLink } = input;
      const isBookingRunning = isWorkspaceBookingRunningWithDatabase(
        orderId,
        db
      );
      if (accessCookie) {
        const link = yield* openHeldReservationLink({
          open: (options) =>
            openReservationAccessCookie(
              { orderId, value: accessCookie },
              options
            ),
          heldLink,
          isBookingRunning,
        });
        if (Option.isSome(link)) {
          return Option.some<ReservationViewer>("customer");
        }
      }

      const identity = requireActive.pipe(
        Effect.tap(({ accountId }) => requireAccountActivity(links, accountId))
      );
      const customer = yield* Effect.gen(function* () {
        const account = yield* identity;
        const reservation = yield* findById(orderId);
        if (!reservation) return false;
        return (
          (yield* linkedCustomer(account.accountId)) ===
          reservation.dotyposCustomerId
        );
      }).pipe(Effect.result);
      if (Result.isSuccess(customer) && customer.success) {
        return Option.some<ReservationViewer>("customer");
      }

      if (invitationCookie) {
        const invitation = yield* openHeldReservationLink({
          open: (options) =>
            openReservationInvitationCookie(
              { orderId, value: invitationCookie },
              options
            ),
          heldLink,
          isBookingRunning,
        });
        if (Option.isSome(invitation)) {
          const [invitee] = yield* db
            .select({ id: reservationInvitees.id })
            .from(reservationInvitees)
            .where(
              and(
                eq(reservationInvitees.workspaceReservationId, orderId),
                eq(reservationInvitees.id, invitation.value.inviteeId),
                isNotNull(reservationInvitees.keyId)
              )
            )
            .limit(1);
          if (invitee) return Option.some<ReservationViewer>("invitee");
        }
      }

      // A read that failed can't tell a stranger from the customer.
      const customerCheckOutage =
        Result.isFailure(customer) &&
        !(
          customer.failure instanceof CustomerAccountAccessError &&
          customer.failure.reason !== "unavailable"
        )
          ? Option.some(customer.failure)
          : Option.none();
      const refused = Option.match(customerCheckOutage, {
        onNone: () => Effect.succeed(Option.none<ReservationViewer>()),
        onSome: Effect.fail,
      });
      // `refused` already reports an outage of the customer check.
      const logLostAccount = <E>(failure: E) =>
        Option.isSome(customerCheckOutage) || isCustomerAccountRefusal(failure)
          ? Effect.void
          : logUnavailableFailure("invalid_link", failure);
      const account = yield* identity.pipe(
        Effect.tapError(logLostAccount),
        Effect.option
      );
      if (Option.isNone(account)) return yield* refused;
      const linked = yield* linkedCustomer(account.value.accountId).pipe(
        Effect.tapError(logLostAccount),
        Effect.option
      );
      const invited = yield* signedInInvitee(
        orderId,
        account.value,
        Option.getOrUndefined(linked)
      );
      return invited
        ? Option.some<ReservationViewer>("invitee")
        : yield* refused;
    });
});
