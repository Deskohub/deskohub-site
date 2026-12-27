import type {
  CustomerReservationOrderId,
  CustomerTeamTableStatus,
} from "@deskohub/workspace-customer-api";
import { Effect } from "effect";
import { Atom } from "effect/reactivity";
import { CustomerApi } from "../../customer-api/customer-api.service";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import {
  customerWrite,
  whenUnclear,
} from "../../customer-api/customer-request";
import type { AppLocale } from "../../i18n/app-locale";
import { readOrderStatus } from "./order-status-state";

/**
 * When adding invitees ends, as the server says. The write endpoint authorizes
 * the viewer.
 */
export const teamTableInviteeAdditionEndsAt = (
  order: CustomerTeamTableStatus
): number | undefined => {
  const endsAt =
    order.inviteeAdditionEndsAt === undefined
      ? derivedAdditionEndsAt(order)
      : order.inviteeAdditionEndsAt;
  const end = Date.parse(endsAt ?? "");
  return Number.isFinite(end) ? end : undefined;
};

// For a server that doesn't send the end yet. It can't tell for a booking off
// a quarter hour, whose status names no product.
const derivedAdditionEndsAt = (order: CustomerTeamTableStatus) => {
  const { people, product, endsAt } = order;
  if (
    order.paymentStatus !== "paid" ||
    order.reservationCancelled === true ||
    order.withdrawal !== undefined ||
    order.reviewSandbox === true ||
    // Resendable requires the live Dotypos record to be confirmed.
    people?.resendable !== true ||
    product === undefined ||
    Number(people.contactAttends) + people.invitees.length >= product.seats
  )
    return undefined;
  return endsAt;
};

const sameEmail = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * An addition with an unclear answer, settled by the people the booking holds
 * now; unknown when they can't be read. Adding the same person again is
 * harmless: the server refuses a duplicate.
 */
const settleAddition = (orderId: CustomerReservationOrderId, email: string) =>
  readOrderStatus(orderId, "table").pipe(
    Effect.map(({ people }) => {
      if (people === undefined) return "unknown" as const;
      return people.invitees.some((invitee) => sameEmail(invitee.email, email))
        ? ("added" as const)
        : ("not-added" as const);
    }),
    Effect.orElseSucceed(() => "unknown" as const)
  );

export const addTeamTableInvitee = (
  orderId: CustomerReservationOrderId,
  locale: AppLocale,
  email: string
) =>
  Effect.service(CustomerApi).pipe(
    Effect.flatMap((api) =>
      api.teamTable
        .addInvitees({
          params: { orderId },
          payload: { locale, emails: [email] },
        })
        .pipe(customerWrite)
    ),
    Effect.as("added" as const),
    Effect.catchTags({
      CustomerTeamTableInvitationRejected: ({ reason }) =>
        Effect.succeed(reason),
      CustomerReservationNotFound: () =>
        Effect.succeed("not-confirmed" as const),
      ...whenUnclear(() => settleAddition(orderId, email)),
    })
  );

export const addTeamTableInviteeAtom = Atom.family(
  (orderId: CustomerReservationOrderId) =>
    customerDataRuntime.fn(
      ({
        locale,
        email,
      }: {
        readonly locale: AppLocale;
        readonly email: string;
      }) => addTeamTableInvitee(orderId, locale, email)
    )
);
