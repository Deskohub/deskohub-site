import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type CapabilityCookie,
  type CapabilityExchange,
  CapabilityExchangeRejected,
  reservationAccessTokenSchema,
  reservationInvitationTokenSchema,
} from "@deskohub/workspace-rpc";
import { Effect, Predicate, Schema } from "effect";
import { exchangeUnlimitedAccessToken } from "../../passes/backend/unlimited-access-capability";
import { heldReservationLinkMaxAgeSeconds } from "./held-reservation-link";
import {
  createReservationAccessCookieCapability,
  issueReservationAccessCookie,
} from "./reservation-access-cookie";
import { openReservationAccessToken } from "./reservation-access-token";
import {
  issueReservationInvitationCookie,
  openReservationInvitationToken,
} from "./reservation-invitation-capability";

const keyFaultCodes: ReadonlySet<unknown> = new Set([
  "missing-secret",
  "invalid-secret",
  "store-unavailable",
]);

/** Whether the signing keys failed, in `error` or in a failure behind it. */
const isKeyFault = <E>(error: E): boolean =>
  (Predicate.hasProperty(error, "code") && keyFaultCodes.has(error.code)) ||
  (Predicate.hasProperty(error, "cause") && isKeyFault(error.cause));

/**
 * Refuses a link that doesn't open. Missing or unreadable signing keys say
 * nothing about the link, so they crash the call, which logs them, and the
 * website asks the person to try again.
 */
const orExchangeRejected = <A, E, R>(exchange: Effect.Effect<A, E, R>) =>
  exchange.pipe(
    Effect.catch((error) =>
      isKeyFault(error)
        ? Effect.die(error)
        : Effect.fail(new CapabilityExchangeRejected())
    )
  );

export const exchangeCapability = (
  input: typeof CapabilityExchange.Type
): Effect.Effect<typeof CapabilityCookie.Type, CapabilityExchangeRejected> =>
  Effect.gen(function* () {
    const { locale } = input;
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
      return {
        ...cookie,
        expiresAt: expires.getTime(),
        keepForSeconds: heldReservationLinkMaxAgeSeconds,
      };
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
    return {
      ...cookie,
      expiresAt: expires.getTime(),
      keepForSeconds: heldReservationLinkMaxAgeSeconds,
    };
  }).pipe(orExchangeRejected);
