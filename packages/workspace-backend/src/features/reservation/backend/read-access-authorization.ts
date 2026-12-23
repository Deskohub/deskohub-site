import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type CustomerAccountAccessError,
  customerAccountUnavailable,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/invitee-email";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { Cause, Effect, Option, Result } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { reservationInvitees } from "../../../db/schema";
import type { CustomerAccountSession } from "../../account/auth/customer-account-session";
import { requireAccountActivity } from "../../account/backend/customer-account-activity";
import { CustomerAccountLinkRepository } from "../../account/backend/customer-account-link.repository";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "../../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../../account/backend/customer-dotypos-adapter.service";
import {
  customerAccountLinkSteps,
  resolveHeldCustomerAccountLink,
} from "../../account/backend/held-customer-account-link";
import { ReservationInviteeEmailKeys } from "../../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { openReservationAccessCookie } from "./reservation-access-cookie";
import type {
  ReservationAccessRequest,
  ReservationViewer,
} from "./reservation-access-reader";
import { openReservationInvitationCookie } from "./reservation-invitation-capability";
import { findWorkspaceReservationByIdWithDatabase } from "./workspace-reservation-lookup";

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
    const marker = yield* reviews
      .isReviewAccount(accountId)
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Account review marker unavailable").pipe(
                Effect.as("unreadable" as const)
              )
        )
      );
    if (marker === true) return undefined;
    return yield* sections
      .withActiveAccount(
        accountId,
        Effect.flatMap(HeldCustomerAccount, ({ email }) =>
          sections.withCustomerEmail(
            email,
            resolveHeldCustomerAccountLink(
              customerAccountLinkSteps(links, dotypos, (id) =>
                // An existing link wins. Without one, guard before querying Dotypos.
                marker === "unreadable"
                  ? Effect.succeed(true)
                  : reviews.isReviewAccount(id)
              )
            )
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
        Effect.mapError(() => customerAccountUnavailable("account-link.read")),
        Effect.map((rows) => rows.length > 0)
      );

  return (
    requireActive: Effect.Effect<
      CustomerAccountSession,
      CustomerAccountAccessError
    >
  ) =>
    Effect.fnUntraced(function* (input: ReservationAccessRequest) {
      const { orderId } = input;
      if (
        input.accessCookie &&
        (yield* openReservationAccessCookie({
          orderId,
          value: input.accessCookie,
        }).pipe(Effect.isSuccess))
      ) {
        return Option.some<ReservationViewer>("customer");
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

      if (input.invitationCookie) {
        const invitation = yield* openReservationInvitationCookie({
          orderId,
          value: input.invitationCookie,
        }).pipe(Effect.option);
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

      const account = yield* identity.pipe(Effect.option);
      if (Option.isNone(account)) return Option.none<ReservationViewer>();
      const linked = yield* linkedCustomer(account.value.accountId).pipe(
        Effect.option
      );
      const invited = yield* signedInInvitee(
        orderId,
        account.value,
        Option.getOrUndefined(linked)
      );
      return invited
        ? Option.some<ReservationViewer>("invitee")
        : Option.none<ReservationViewer>();
    });
});
