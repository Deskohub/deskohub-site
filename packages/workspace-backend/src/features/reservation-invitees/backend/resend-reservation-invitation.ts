import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Option } from "effect";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { ReservationAuthorizationService } from "../../reservation/backend/reservation-authorization.service";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../../reservation/backend/workspace-reservation.service";
import { WithdrawalRepository } from "../../withdrawal/backend/withdrawal.repository";
import type { ReservationInviteeId } from "../reservation-invitee";
import { InvitationResendRefused } from "./reservation-invitations.service";
import { ReservationInviteeNoticeWorker } from "./reservation-invitee-notice-worker";
import { ReservationInvitees } from "./reservation-invitees.service";

export const resendAuthorizedReservationInvitation = Effect.fn(
  "reservationInvitations.resendAuthorized"
)(function* (input: {
  readonly orderId: WorkspaceReservationId;
  readonly inviteeId: ReservationInviteeId;
  readonly locale: Locale;
  readonly accessCookie?: string;
}) {
  const { orderId, inviteeId, locale, accessCookie } = input;
  const authorization = yield* ReservationAuthorizationService;
  if (
    !(yield* authorization.authorize({
      orderId,
      locale,
      accessCookie,
      permission: "resend-invitation",
    }))
  ) {
    return yield* new InvitationResendRefused({
      refusal: { reason: "not-found" },
    });
  }

  return yield* WorkspaceLockSections.reservationInviteeNotices(orderId)(
    Effect.gen(function* () {
      const reservations = yield* WorkspaceReservationRepository;
      const stored = yield* reservations.findById(orderId);
      if (
        stored?.reservationDetails.kind !== "office" &&
        stored?.reservationDetails.kind !== "table"
      ) {
        return yield* new InvitationResendRefused({
          refusal: { reason: "not-found" },
        });
      }
      const invitees = yield* ReservationInvitees;
      const found = yield* invitees.find(orderId, inviteeId);
      if (Option.isNone(found) || found.value.email === null) {
        return yield* new InvitationResendRefused({
          refusal: { reason: "not-found" },
        });
      }
      const invitee = { ...found.value, email: found.value.email };
      if (
        stored.paymentState !== "paid" ||
        stored.reservationState !== "confirmed"
      ) {
        return yield* new InvitationResendRefused({
          refusal: { reason: "not-confirmed" },
        });
      }
      const withdrawals = yield* WithdrawalRepository;
      const withdrawal = yield* withdrawals.findByContract({
        kind: "reservation",
        id: orderId,
      });
      if (Option.isSome(withdrawal)) {
        return yield* new InvitationResendRefused({
          refusal: { reason: "not-confirmed" },
        });
      }

      const workspace = yield* WorkspaceReservationService;
      const reservation = yield* workspace.getReservation(orderId);
      if (reservation.providerStatus !== "CONFIRMED") {
        return yield* new InvitationResendRefused({
          refusal: { reason: "not-confirmed" },
        });
      }
      const notices = yield* ReservationInviteeNoticeWorker;
      return yield* notices.resendUnderNoticeLock({ reservation, invitee });
    }).pipe(Effect.timeout("8 seconds"))
  );
});
