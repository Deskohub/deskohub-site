import type { CheckoutOfficePeople } from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-checkout-view";

export {
  type CheckoutOfficePeople,
  getPayStateCheckoutView,
  type PayStateCheckoutView,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-checkout-view";

import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import type { CheckoutOfficeSelection } from "@deskohub/workspace-domain/features/reservation/reservation-checkout-contact";
import { Effect, Layer, Option } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import type { Locale } from "@/features/i18n";
import { isReservationSupersedable } from "@/features/reservation/backend/reservation-supersession";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import {
  type BookedOfficePeople,
  getBookedPeopleQuery,
  ReservationInvitees,
} from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { currentInstant } from "@/shared/utils/temporal";
import { PayState } from "./pay-state";

const toCheckoutOfficePeople = (
  people: BookedOfficePeople
): CheckoutOfficePeople => ({
  contactAttends: people.contactAttends,
  invitees: people.invitees.map(({ email }) => email),
});

/**
 * Who is coming to a Pay state's order, when it is an office booked with a
 * people list.
 */
export const findCheckoutOfficePeople = Effect.fn(
  "payState.findCheckoutOfficePeople"
)(function* (orderId: WorkspaceReservationId) {
  const reservation = yield* WorkspaceReservationRepository.pipe(
    Effect.flatMap((reservations) => reservations.findById(orderId))
  );
  if (!reservation) return Option.none<CheckoutOfficePeople>();
  const booked = yield* ReservationInvitees.pipe(
    Effect.flatMap((invitees) =>
      invitees.findBookedPeople(getBookedPeopleQuery(reservation))
    )
  );
  return Option.map(booked, toCheckoutOfficePeople);
});

/**
 * Reads the attendees of a held Office or Team Table when the Pay token
 * belongs to this visitor. An order without an account author can be
 * recovered with its existing signed Pay token.
 */
export const findCheckoutOfficeSelectionForVisitor = Effect.fn(
  "payState.findCheckoutOfficeSelectionForVisitor"
)(function* (input: {
  readonly payStateToken: string;
  readonly locale: Locale;
}) {
  const state = yield* PayState.open(input.payStateToken, {
    locale: input.locale,
  });
  if (state.reservation.kind !== "office" && state.reservation.kind !== "table")
    return Option.none<CheckoutOfficeSelection>();
  const { kind, seats } = state.reservation;

  const reservations = yield* WorkspaceReservationRepository;
  const reservation = yield* reservations.findById(state.orderId);
  if (
    reservation?.reservationDetails.kind !== kind ||
    !isReservationSupersedable(reservation) ||
    !reservation.reservationHoldExpiresAt
  ) {
    return Option.none<CheckoutOfficeSelection>();
  }
  const now = yield* currentInstant;
  if (
    Temporal.Instant.compare(reservation.reservationHoldExpiresAt, now) <= 0
  ) {
    return Option.none<CheckoutOfficeSelection>();
  }
  if (reservation.authorAccountId !== null) {
    const authentication = yield* CustomerAuthentication;
    const session = yield* authentication.currentUser;
    if (
      session?.accountId !== reservation.authorAccountId ||
      session.deletionRequested
    ) {
      return Option.none<CheckoutOfficeSelection>();
    }
  }

  // A null marker means the checkout never recorded a guest list. A list
  // that cannot be read must not silently become a seat-only checkout.
  if (reservation.officeContactAttends === null) {
    return kind === "office"
      ? Option.some<CheckoutOfficeSelection>({ kind: "seats", seats })
      : Option.none<CheckoutOfficeSelection>();
  }

  const invitees = yield* ReservationInvitees;
  const booked = yield* invitees.findBookedPeople(
    getBookedPeopleQuery(reservation)
  );
  return Option.map(
    booked,
    (people): CheckoutOfficeSelection => ({
      kind: "people",
      people: toCheckoutOfficePeople(people),
    })
  );
});

export const checkoutOfficeSelectionForVisitorServices = Layer.mergeAll(
  CustomerAuthentication.Default,
  ReservationInvitees.Default,
  SealedStateKeys.Default,
  WorkspaceReservationRepository.Live
);
