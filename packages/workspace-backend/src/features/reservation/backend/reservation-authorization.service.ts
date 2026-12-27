import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type {
  ReservationAccessToken,
  ReservationInvitationToken,
} from "@deskohub/workspace-rpc";
import { Context, Effect, Layer, Option, Result } from "effect";
import { CustomerAccountReservationOwnership } from "../../account/backend/customer-account-reservation-ownership";
import { ReservationInvitees } from "../../reservation-invitees/backend/reservation-invitees.service";
import { ReviewSandbox } from "../../review-accounts/backend/review-sandbox.service";
import {
  type HeldReservationLink,
  openHeldReservationLink,
} from "./held-reservation-link";
import { openReservationAccessCookie } from "./reservation-access-cookie";
import { openReservationAccessToken } from "./reservation-access-token";
import { ReservationAuthorizationUnavailableError } from "./reservation-authorization-error";
import {
  authorizeReservationCustomer,
  unlessReservationAccountDenied,
} from "./reservation-customer-authorization";
import {
  openReservationInvitationCookie,
  openReservationInvitationToken,
} from "./reservation-invitation-capability";
import { WorkspaceReservationRepository } from "./workspace-reservation.repository";

/** What a visitor may see of a reservation. */
type ReservationPermission =
  | "view-status"
  | "open-payment-page"
  | "retry-payment"
  | "view-access-code"
  | "view-invoice"
  | "resend-invitation"
  | "add-invitees";

/**
 * Who may see what. The customer's emailed capability links, the access
 * cookie, and the account linked to the reservation's customer see
 * everything. The author's session sees the status and may open its unpaid
 * payment page again, so the door access code and the invoice stay with the
 * customer the reservation was booked for.
 */
const reservationAccessPolicy = {
  capability: [
    "view-status",
    "open-payment-page",
    "retry-payment",
    "view-access-code",
    "view-invoice",
    "resend-invitation",
    "add-invitees",
  ],
  customer: [
    "view-status",
    "open-payment-page",
    "retry-payment",
    "view-access-code",
    "view-invoice",
    "resend-invitation",
    "add-invitees",
  ],
  author: [
    "view-status",
    "open-payment-page",
    "retry-payment",
    "resend-invitation",
    "add-invitees",
  ],
  // A person the booker invited sees the door code and nothing else of the
  // order: no status, payment, invoice or other people.
  invitee: ["view-access-code"],
} as const satisfies Record<string, readonly ReservationPermission[]>;

/**
 * Whom a reservation page shows itself to: its customer (the emailed links,
 * the access cookie, the author or the linked account), or a person the
 * booker invited, who gets the guest view.
 */
type ReservationViewer = "customer" | "invitee";

const grants = (
  grant: keyof typeof reservationAccessPolicy,
  permission: ReservationPermission
) => reservationAccessPolicy[grant].some((granted) => granted === permission);

export type ReservationAuthorizationInput = {
  readonly accessCookie?: string;
  readonly accessToken?: ReservationAccessToken;
  /** The invitation cookie an invited person's link was exchanged for. */
  readonly invitationCookie?: string;
  readonly invitationToken?: ReservationInvitationToken;
  /** What a cookie older than a day counts for. */
  readonly heldLink?: HeldReservationLink;
  readonly locale: Locale;
  readonly orderId: WorkspaceReservationId;
  readonly permission: ReservationPermission;
};

export interface IReservationAuthorizationService {
  /** Denies the visitor whenever a read fails. */
  readonly isAuthorized: (
    input: ReservationAuthorizationInput
  ) => Effect.Effect<boolean>;
  /**
   * Decides like `isAuthorized`, but reports a failed account, customer link,
   * reservation, or review sandbox read instead of denying. A signed-out or
   * unlinked visitor is still denied.
   */
  readonly authorize: (
    input: ReservationAuthorizationInput
  ) => Effect.Effect<boolean, ReservationAuthorizationUnavailableError>;
  /**
   * Decides like `authorize`, and names whom the page shows itself to; none
   * for a visitor it denies.
   */
  readonly authorizeViewer: (
    input: ReservationAuthorizationInput
  ) => Effect.Effect<
    Option.Option<ReservationViewer>,
    ReservationAuthorizationUnavailableError
  >;
}

const capabilityIsValid = Effect.fn(
  "ReservationAuthorizationService.capabilityIsValid"
)(function* <E, R>(
  input: ReservationAuthorizationInput,
  isBookingRunning: Effect.Effect<boolean, E, R>
) {
  const { accessCookie, accessToken, orderId, locale, heldLink } = input;
  if (accessCookie) {
    const cookie = yield* openHeldReservationLink({
      open: (options) =>
        openReservationAccessCookie({ value: accessCookie, orderId }, options),
      heldLink,
      isBookingRunning,
    });
    if (Option.isSome(cookie)) return true;
  }

  return accessToken
    ? yield* openReservationAccessToken({
        token: accessToken,
        orderId,
        locale,
      }).pipe(Effect.isSuccess)
    : false;
});

/** The invitee an invitation cookie or link names, if one opens. */
const openedInvitation = Effect.fn(
  "ReservationAuthorizationService.openedInvitation"
)(function* <E, R>(
  input: ReservationAuthorizationInput,
  isBookingRunning: Effect.Effect<boolean, E, R>
) {
  const { invitationCookie, orderId, heldLink } = input;
  if (invitationCookie) {
    const cookie = yield* openHeldReservationLink({
      open: (options) =>
        openReservationInvitationCookie(
          { value: invitationCookie, orderId },
          options
        ),
      heldLink,
      isBookingRunning,
    });
    if (Option.isSome(cookie)) return cookie;
  }
  if (input.invitationToken) {
    return yield* openReservationInvitationToken({
      token: input.invitationToken,
      orderId,
      locale: input.locale,
    }).pipe(Effect.option);
  }
  return Option.none();
});

export class ReservationAuthorizationService extends Context.Service<
  ReservationAuthorizationService,
  IReservationAuthorizationService
>()("@deskohub-workspace/reservation/ReservationAuthorizationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const ownership = yield* CustomerAccountReservationOwnership;
      const reservations = yield* WorkspaceReservationRepository;
      const reviewSandbox = yield* ReviewSandbox;
      const invitees = yield* ReservationInvitees;

      /**
       * Whether the visitor was invited: an invitation cookie or link whose
       * invitee is still on the reservation, or a signed-in account whose
       * verified email, account or Dotypos customer a row names.
       */
      const isInvitee = Effect.fnUntraced(function* (
        input: ReservationAuthorizationInput
      ) {
        if (!grants("invitee", input.permission)) return false;
        const invitation = yield* openedInvitation(
          input,
          reservations.isBookingRunning(input.orderId)
        );
        if (Option.isSome(invitation)) {
          if (
            yield* invitees.hasInvitation(
              input.orderId,
              invitation.value.inviteeId
            )
          )
            return true;
        }

        const account = yield* unlessReservationAccountDenied(
          ownership.activeAccount
        );
        if (Option.isNone(account)) return false;
        const linked = yield* ownership.resolve.pipe(Effect.option);
        const invited = yield* invitees.findInvitedReservations({
          accountId: account.value.accountId,
          email: account.value.email,
          dotyposCustomerId: Option.match(linked, {
            onNone: () => null,
            onSome: (found) => found.dotyposCustomerId,
          }),
        });
        return invited.includes(input.orderId);
      });

      const decideCustomer = (input: ReservationAuthorizationInput) =>
        authorizeReservationCustomer({
          orderId: input.orderId,
          capability: grants("capability", input.permission)
            ? capabilityIsValid(
                input,
                reservations.isBookingRunning(input.orderId)
              )
            : Effect.succeed(false),
          author: grants("author", input.permission),
          customer: grants("customer", input.permission),
          activeAccountId: ownership.activeAccountId,
          linkedAccount: ownership.resolve,
          findReservation: reservations.findById,
          isSandboxOrder: reviewSandbox.isOrderOf,
        });

      const decide = Effect.fnUntraced(function* (
        input: ReservationAuthorizationInput
      ) {
        const customer = yield* decideCustomer(input).pipe(Effect.result);
        if (Result.isSuccess(customer) && customer.success) {
          return Option.some<ReservationViewer>("customer");
        }
        if (yield* isInvitee(input))
          return Option.some<ReservationViewer>("invitee");
        if (Result.isFailure(customer))
          return yield* Effect.fail(customer.failure);
        return Option.none<ReservationViewer>();
      });

      const authorizeViewer = Effect.fn(
        "ReservationAuthorizationService.authorizeViewer"
      )((input: ReservationAuthorizationInput) =>
        decide(input).pipe(
          Effect.mapError(
            (cause) =>
              new ReservationAuthorizationUnavailableError({
                orderId: input.orderId,
                cause,
              })
          )
        )
      );

      const authorize = Effect.fn("ReservationAuthorizationService.authorize")(
        (input: ReservationAuthorizationInput) =>
          authorizeViewer(input).pipe(Effect.map(Option.isSome))
      );

      const isAuthorized = Effect.fn(
        "ReservationAuthorizationService.isAuthorized"
      )((input: ReservationAuthorizationInput) =>
        authorize(input).pipe(Effect.orElseSucceed(() => false))
      );

      return {
        isAuthorized,
        authorize,
        authorizeViewer,
      } satisfies IReservationAuthorizationService;
    })
  );
}
