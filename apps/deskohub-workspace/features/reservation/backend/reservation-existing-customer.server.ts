import "server-only";

import type { CoworkReservationInput } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import type { MeetingRoomReservationInput } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation.i18n";
import type { ReservationCheckoutAccount } from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import { Effect, Layer, Result } from "effect";
import { cache } from "react";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountContactService } from "@/features/account/backend/customer-account-contact.service";
import { MarketingConsentLedger } from "@/features/legal/backend/marketing-consent-ledger";
import { getMeetingRoomReservationDuration } from "@/features/reservation/meeting-room-reservation-duration";
import { getMeetingRoomReservationInterval } from "@/features/reservation/meeting-room-reservation-time";
import type { WorkspaceReservationKind } from "@/features/reservation/reservation-kind";
import {
  getMeetingRoomAvailabilityQuery,
  isCoworkOfferAvailable,
  isMeetingRoomAvailable,
  type WorkspaceAvailabilityQuery,
} from "@/features/reservation/workspace-availability";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  answerReservationCheckoutAccount,
  CustomerLastReservationService,
  readReservationCheckoutAccount,
} from "./customer-last-reservation.service";
import { reservationCheckoutAccountWithTransport } from "./reservation-contact-transport.server";
import {
  loadAvailability,
  WorkspaceAvailabilityLoaderLive,
} from "./workspace-availability-loader";

/**
 * Who reaches a reservation page's contact-details step: signed out, signed
 * in without a usable profile, signed in with an email only support can link,
 * or the linked customer the page books for by default, with their latest
 * reservation of the page's family. An account that can't be read is
 * `unavailable`, so the page offers a retry instead of booking as someone it
 * doesn't know; without account configuration, every visitor is signed out.
 */
export const loadReservationCheckoutAccount = cache(
  async <Kind extends WorkspaceReservationKind>(
    kind: Kind
  ): Promise<ReservationCheckoutAccount<Kind>> => {
    const ordinary = readReservationCheckoutAccount(kind).pipe(
      Effect.provide(
        Layer.mergeAll(
          CurrentCustomerAccount.Live,
          CustomerAccountContactService.Live,
          CustomerLastReservationService.Live,
          MarketingConsentLedger.Live
        )
      ),
      answerReservationCheckoutAccount
    );
    return await reservationCheckoutAccountWithTransport(kind, ordinary).pipe(
      runWorkspaceEffect("reservation.existing-customer", { boundary: "page" })
    );
  }
);

/**
 * Availability for a remembered reservation option, from the loader the page
 * reads its own availability with. A failure is logged and reads as
 * unavailable so the form opens on the usual defaults instead.
 */
const loadRememberedOptionAvailability = (query: WorkspaceAvailabilityQuery) =>
  loadAvailability({ query }).pipe(
    Effect.provide(WorkspaceAvailabilityLoaderLive),
    Effect.tapError((error) =>
      Effect.logWarning("Remembered reservation option availability failed", {
        error,
      })
    ),
    Effect.result
  );

/** Whether a remembered cowork offer is still bookable on the form's date. */
export const isRememberedCoworkOfferAvailable = Effect.fn(
  "reservation.isRememberedCoworkOfferAvailable"
)(function* ({
  date,
  entryTier,
  monitorOption,
}: Pick<CoworkReservationInput, "date" | "entryTier" | "monitorOption">) {
  const offer = { date, entryTier, ...(monitorOption && { monitorOption }) };
  const availability = yield* loadRememberedOptionAvailability({
    kind: "cowork",
    from: date,
    to: date,
    ...offer,
  });

  return (
    Result.isSuccess(availability) &&
    isCoworkOfferAvailable(availability.success, offer)
  );
});

/** Whether the meeting room is free for a remembered duration. */
export const isRememberedMeetingRoomReservationAvailable = Effect.fn(
  "reservation.isRememberedMeetingRoomReservationAvailable"
)(function* ({
  duration,
  startDateTime,
}: Pick<MeetingRoomReservationInput, "duration" | "startDateTime">) {
  const interval = getMeetingRoomReservationInterval(
    startDateTime,
    getMeetingRoomReservationDuration(duration)
  );
  if (!interval) return false;

  const availability = yield* loadRememberedOptionAvailability(
    getMeetingRoomAvailabilityQuery(interval)
  );

  return (
    Result.isSuccess(availability) &&
    isMeetingRoomAvailable(availability.success)
  );
});
