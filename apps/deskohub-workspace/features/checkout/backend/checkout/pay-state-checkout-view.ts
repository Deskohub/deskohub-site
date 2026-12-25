import { toCheckoutOfficePeople } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-office-people";

export {
  getPayStateCheckoutView,
  type PayStateCheckoutView,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-checkout-view";

import { findSupersedableHold } from "@deskohub/workspace-backend/features/reservation/backend/reservation-supersession";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import type { CheckoutOfficeSelection } from "@deskohub/workspace-domain/features/reservation/reservation-checkout-contact";
import { Effect, Layer, Option } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import type { Locale } from "@/features/i18n";
import {
  getBookedPeopleQuery,
  ReservationInvitees,
} from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { currentInstant } from "@/shared/utils/temporal";
import { PayState } from "./pay-state";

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
    !reservation.reservationHoldExpiresAt ||
    !(yield* findSupersedableHold(
      reservation,
      reservations.hasLatePayment(reservation.id)
    ))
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
