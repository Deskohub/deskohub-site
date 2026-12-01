import { openReservationAccessToken } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token";
import { ReservationAuthorizationUnavailableError } from "@deskohub/workspace-backend/features/reservation/backend/reservation-authorization-error";
import {
  authorizeReservationCustomer,
  unlessReservationAccountDenied,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-customer-authorization";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Context, Effect, Layer, Option, Result } from "effect";
import { CustomerAccountReservationOwnership } from "@/features/account";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import type { Locale } from "@/features/i18n";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import type {
  ReservationAccessToken,
  ReservationInvitationToken,
} from "@/features/reservation/reservation-access-token";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { ReviewSandbox } from "@/features/review-accounts";
import {
  openReservationAccessCookie,
  type ReservationAccessCookieOptions,
} from "./reservation-access-cookie";
import {
  openReservationInvitationCookie,
  openReservationInvitationToken,
} from "./reservation-invitation-capability";

export { ReservationAuthorizationUnavailableError };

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
)(function* (
  input: ReservationAuthorizationInput,
  options: ReservationAccessCookieOptions = {}
) {
  if (input.accessCookie) {
    const cookie = yield* openReservationAccessCookie(
      { value: input.accessCookie, orderId: input.orderId },
      options
    ).pipe(Effect.result);
    if (Result.isSuccess(cookie)) return true;
  }

  if (input.accessToken) {
    const token = yield* openReservationAccessToken(
      {
        token: input.accessToken,
        orderId: input.orderId,
        locale: input.locale,
      },
      options
    ).pipe(Effect.result);
    if (Result.isSuccess(token)) return true;
  }

  return false;
});

/** The invitee an invitation cookie or link names, if one opens. */
const openedInvitation = Effect.fn(
  "ReservationAuthorizationService.openedInvitation"
)(function* (input: ReservationAuthorizationInput) {
  if (input.invitationCookie) {
    const cookie = yield* openReservationInvitationCookie({
      value: input.invitationCookie,
      orderId: input.orderId,
    }).pipe(Effect.option);
    if (Option.isSome(cookie)) return cookie;
  }
  if (input.invitationToken) {
    return yield* openReservationInvitationToken({
      token: input.invitationToken,
      orderId: input.orderId,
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
        const invitation = yield* openedInvitation(input);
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
            ? capabilityIsValid(input)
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

  /**
   * The service deciding for the account the `CustomerAuthentication` the
   * caller provides reads, such as the customer API's session.
   */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountReservationOwnership.ForProvidedAuthentication,
        WorkspaceReservationRepository.Live,
        ReviewSandbox.Live,
        ReservationInvitees.Default
      )
    )
  );

  /** The service deciding for the browser session's account. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
