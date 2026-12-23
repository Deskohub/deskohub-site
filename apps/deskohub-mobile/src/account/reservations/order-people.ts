import type {
  CustomerReservationInvitee,
  CustomerReservationOrderId,
  CustomerReservationParty,
} from "@deskohub/workspace-customer-api";
import { Data, DateTime, Effect, Option } from "effect";
import { Atom } from "effect/reactivity";
import { CustomerApi } from "../../customer-api/customer-api.service";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import {
  customerWrite,
  whenUnclear,
} from "../../customer-api/customer-request";
import { readOrderStatus } from "./order-status-state";
import type { ReservationOrder } from "./status-refresh";

/**
 * Who the order's contact is to the signed-in account, from the order's row
 * in a fresh history read: the customer the account booked it for (named
 * when their name could be read), else the account itself ("You"). Unknown
 * without a fresh row: a saved row keeps no party, and a new order may not
 * be listed yet.
 */
export type OrderContact = Data.TaggedEnum<{
  You: Record<never, never>;
  Customer: { readonly name: Option.Option<string> };
  Unknown: Record<never, never>;
}>;
export const OrderContact = Data.taggedEnum<OrderContact>();

export const orderContactOf = (
  freshRow: Option.Option<{ readonly party?: CustomerReservationParty }>
): OrderContact =>
  Option.match(freshRow, {
    onNone: () => OrderContact.Unknown(),
    onSome: ({ party }) =>
      party?.kind === "booked-for"
        ? OrderContact.Customer({
            name: Option.fromNullishOr(party.customerName),
          })
        : OrderContact.You(),
  });

/** What asking for an invitation again came to. */
export type InvitationResend = Data.TaggedEnum<{
  /** Sent at `sentAt`; the next resend opens at `availableAt` (ISO instants). */
  Sent: { readonly sentAt: string; readonly availableAt: string };
  /** Sent too recently: try again at `retryAt` when the server says. */
  TooSoon: { readonly retryAt: Option.Option<string> };
  /**
   * The answer was unclear, and the order shows no newer email or can't be
   * read. The email may have left all the same, and the server then refuses
   * every later resend with the same answer.
   */
  Unconfirmed: Record<never, never>;
  /** The order isn't paid and confirmed, or the person is no longer listed. */
  Refused: Record<never, never>;
}>;
export const InvitationResend = Data.taggedEnum<InvitationResend>();

/** The person to email again, with their latest email this screen knows of. */
export interface InvitationResendRequest {
  readonly invitee: Pick<CustomerReservationInvitee, "id" | "invitationSentAt">;
  readonly kind: ReservationOrder["kind"];
}

/**
 * A resend with an unclear answer, settled by when the order says the
 * person's latest email went out. Asking again is harmless: the server holds
 * the next one back for a minute after each email.
 */
const settleResend = (
  orderId: CustomerReservationOrderId,
  { invitee, kind }: InvitationResendRequest
) =>
  readOrderStatus(orderId, kind).pipe(
    Effect.map(({ people }) => {
      const now = people?.invitees.find(({ id }) => id === invitee.id);
      if (
        now === undefined ||
        now.invitationSentAt === null ||
        now.invitationSentAt === invitee.invitationSentAt
      )
        return InvitationResend.Unconfirmed();
      return InvitationResend.Sent({
        sentAt: now.invitationSentAt,
        availableAt: now.resendAvailableAt ?? now.invitationSentAt,
      });
    }),
    Effect.orElseSucceed(() => InvitationResend.Unconfirmed())
  );

/**
 * Sends an invited person's access email again (POST
 * `/reservations/:orderId/invitees/:inviteeId/invitation`). The server
 * decides whether it may; a refusal is an answer, not a failure.
 */
export const resendInvitation = (
  orderId: CustomerReservationOrderId,
  request: InvitationResendRequest
) =>
  Effect.service(CustomerApi).pipe(
    Effect.flatMap((api) =>
      api.reservations
        .resendInvitation({
          params: { orderId, inviteeId: request.invitee.id },
        })
        .pipe(customerWrite)
    ),
    Effect.map(({ invitationSentAt, resendAvailableAt }) =>
      InvitationResend.Sent({
        sentAt: invitationSentAt,
        availableAt: resendAvailableAt,
      })
    ),
    Effect.catchTags({
      CustomerInvitationResendRefused: ({ reason, retryAt }) =>
        Effect.succeed(
          reason === "cooldown"
            ? InvitationResend.TooSoon({
                retryAt: Option.fromUndefinedOr(retryAt),
              })
            : InvitationResend.Refused()
        ),
      CustomerReservationNotFound: () =>
        Effect.succeed(InvitationResend.Refused()),
      ...whenUnclear(() => settleResend(orderId, request)),
    })
  );

/** Resend for one order's invited people. */
export const resendInvitationAtom = Atom.family(
  (orderId: CustomerReservationOrderId) =>
    customerDataRuntime.fn((request: InvitationResendRequest) =>
      resendInvitation(orderId, request)
    )
);

/**
 * When an eligible person's Resend opens: the later of the server's
 * `resendAvailableAt` and a resend this screen made (`resentUntil`).
 */
export const inviteeResend = (
  resendable: boolean | undefined,
  invitee: Pick<CustomerReservationInvitee, "resendAvailableAt">,
  resentUntil: Option.Option<string>,
  now: DateTime.Utc
): Option.Option<{ readonly opensAt: Option.Option<DateTime.Utc> }> => {
  if (resendable !== true) return Option.none();
  const ahead = [Option.fromUndefinedOr(invitee.resendAvailableAt), resentUntil]
    .flatMap((at) => Option.toArray(Option.flatMap(at, DateTime.make)))
    .filter((at) => DateTime.isGreaterThan(at, now))
    .sort((a, b) => DateTime.toEpochMillis(b) - DateTime.toEpochMillis(a));
  return Option.some({ opensAt: Option.fromUndefinedOr(ahead[0]) });
};
