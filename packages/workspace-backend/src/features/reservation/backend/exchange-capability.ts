import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type CapabilityCookie,
  type CapabilityExchange,
  CapabilityExchangeRejected,
  reservationAccessTokenSchema,
  reservationInvitationTokenSchema,
} from "@deskohub/workspace-rpc";
import { Effect, Schema } from "effect";
import { exchangeUnlimitedAccessToken } from "../../passes/backend/unlimited-access-capability";
import {
  createReservationAccessCookieCapability,
  issueReservationAccessCookie,
} from "./reservation-access-cookie";
import { openReservationAccessToken } from "./reservation-access-token";
import {
  issueReservationInvitationCookie,
  openReservationInvitationToken,
} from "./reservation-invitation-capability";

export const exchangeCapability = (
  input: typeof CapabilityExchange.Type,
  locale: SupportedLocale
): Effect.Effect<typeof CapabilityCookie.Type, CapabilityExchangeRejected> =>
  Effect.gen(function* () {
    if (input.kind === "unlimited-pass") {
      const orderId = yield* Schema.decodeEffect(orderIdSchema)(input.orderId);
      return yield* exchangeUnlimitedAccessToken({ ...input, orderId, locale });
    }

    const orderId = yield* Schema.decodeEffect(workspaceReservationIdSchema)(
      input.orderId
    );
    if (input.kind === "invitation") {
      const token = yield* Schema.decodeEffect(
        reservationInvitationTokenSchema
      )(input.token);
      const invitation = yield* openReservationInvitationToken({
        token,
        orderId,
        locale,
      });
      const { expires, ...cookie } =
        yield* issueReservationInvitationCookie(invitation);
      return { ...cookie, expiresAt: expires.getTime() };
    }

    const token = yield* Schema.decodeEffect(reservationAccessTokenSchema)(
      input.token
    );
    yield* openReservationAccessToken({ token, orderId, locale });
    const capability = yield* createReservationAccessCookieCapability({
      orderId,
      locale,
    });
    const { expires, ...cookie } = yield* issueReservationAccessCookie({
      orderId,
      capability,
    });
    return { ...cookie, expiresAt: expires.getTime() };
  }).pipe(Effect.mapError(() => new CapabilityExchangeRejected()));
