import "server-only";

import { Effect, Layer } from "effect";
import type { Locale } from "@/features/i18n";
import { readReservationAccessCookie } from "@/features/reservation/backend/reservation-access-cookie";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import type { ReservationInviteeId } from "@/features/reservation-invitees/reservation-invitee";
import { expireCacheTag } from "@/shared/backend/cache-invalidation";
import { getRequestCookies } from "@/shared/backend/utils/request-cookies";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { reservationInviteesBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  addAuthorizedReservationInvitees,
  addReservationInviteesServices,
  type InvitationAddRefused,
} from "./add-reservation-invitees";
import {
  resendAuthorizedReservationInvitation,
  resendReservationInvitationServices,
} from "./resend-reservation-invitation";

export type AddInviteesOutcome =
  | { readonly status: "added"; readonly added: number }
  | {
      readonly status: "refused";
      readonly reason: InvitationAddRefused["refusal"]["reason"];
    }
  | { readonly status: "failed" };

/** The timestamps cross the Server Action boundary as ISO strings. */
export type ResendOutcome =
  | { readonly status: "sent"; readonly resendAvailableAt: string }
  | { readonly status: "cooldown"; readonly retryAt: string }
  | { readonly status: "failed" };

/** The order's access cookie this request carries. */
const accessCookieOf = (orderId: WorkspaceReservationId) =>
  Effect.map(getRequestCookies, (cookies) =>
    readReservationAccessCookie(cookies, orderId)
  );

/**
 * Runs one invitee RPC as this request's caller, with its session and access
 * cookies, and expires the cache tags the backend mutation invalidated.
 */
const callInvitees = <A, E>(
  locale: Locale,
  preview: Effect.Success<typeof reservationInviteesBackend>["preview"],
  call: Parameters<
    typeof withWorkspaceRpcClient<
      { readonly result: A; readonly invalidated: ReadonlyArray<string> },
      E
    >
  >[2]
) =>
  Effect.gen(function* () {
    const headers = yield* currentRequestHeaders;
    const { result, invalidated } = yield* withWorkspaceRpcClient(
      RequestCaller.protectedReservation(headers, locale),
      preview,
      call,
      "protected-reservation"
    );
    yield* Effect.forEach(invalidated, expireCacheTag, { discard: true });
    return result;
  });

/** Adds invitees to the reservation the caller may manage. */
export const addInviteesWithTransport = Effect.fnUntraced(
  function* (input: {
    readonly orderId: WorkspaceReservationId;
    readonly emails: readonly [string, ...string[]];
    readonly locale: Locale;
  }) {
    const { transport, preview } = yield* reservationInviteesBackend;
    if (transport !== "local") {
      return yield* callInvitees(input.locale, preview, (client) =>
        client.addReservationInvitees({
          orderId: input.orderId,
          emails: input.emails,
        })
      );
    }
    return yield* addAuthorizedReservationInvitees({
      ...input,
      accessCookie: yield* accessCookieOf(input.orderId),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          addReservationInviteesServices,
          ReservationAuthorizationService.Live
        )
      ),
      Effect.map(
        ({ added }): AddInviteesOutcome => ({ status: "added", added })
      ),
      Effect.catchTag("InvitationAddRefused", ({ refusal }) =>
        Effect.succeed<AddInviteesOutcome>({
          status: "refused",
          reason: refusal.reason,
        })
      )
    );
  },
  (outcome) =>
    outcome.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reservation invitee addition failed", {
          code: "reservation.invitation.add-failed",
        }).pipe(Effect.as<AddInviteesOutcome>({ status: "failed" }))
      )
    )
);

/** Sends the invitation again, unless it is cooling down. */
export const resendInvitationWithTransport = Effect.fnUntraced(
  function* (input: {
    readonly orderId: WorkspaceReservationId;
    readonly inviteeId: ReservationInviteeId;
    readonly locale: Locale;
  }) {
    const { transport, preview } = yield* reservationInviteesBackend;
    if (transport !== "local") {
      return yield* callInvitees(input.locale, preview, (client) =>
        client.resendReservationInvitation({
          orderId: input.orderId,
          inviteeId: input.inviteeId,
        })
      );
    }
    return yield* resendAuthorizedReservationInvitation({
      ...input,
      accessCookie: yield* accessCookieOf(input.orderId),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          resendReservationInvitationServices,
          ReservationAuthorizationService.Live
        )
      ),
      Effect.map(
        ({ resendAvailableAt }): ResendOutcome => ({
          status: "sent",
          resendAvailableAt: resendAvailableAt.toString(),
        })
      ),
      Effect.catchTag("InvitationResendRefused", ({ refusal }) =>
        Effect.succeed<ResendOutcome>(
          refusal.reason === "cooldown"
            ? { status: "cooldown", retryAt: refusal.retryAt.toString() }
            : { status: "failed" }
        )
      )
    );
  },
  (outcome) =>
    outcome.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reservation invitation resend failed", {
          code: "reservation.invitation.resend-failed",
        }).pipe(Effect.as<ResendOutcome>({ status: "failed" }))
      )
    )
);
