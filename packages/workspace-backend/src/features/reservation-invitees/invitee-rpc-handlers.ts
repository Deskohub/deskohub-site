import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationInviteeIdSchema } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-invitee";
import {
  Caller,
  ReservationInvitationUnavailable,
  ReservationInviteeRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { Cookies } from "effect/http";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { rpcCustomerAuthentication } from "../account/backend/rpc-customer-authentication";
import { CustomerReservationContainerLayers } from "../customer-api/customer-reservation-container-layers";
import {
  CustomerReservationLayers,
  type CustomerReservationServiceLayers,
} from "../customer-api/customer-reservation-layers";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import { addAuthorizedReservationInvitees } from "./backend/add-reservation-invitees";
import { resendAuthorizedReservationInvitation } from "./backend/resend-reservation-invitation";

/** The order, the caller's locale and the order's access cookie it sent. */
const callerOrder = Effect.fnUntraced(function* (rawOrderId: string) {
  const { locale, cookie } = yield* Caller;
  const orderId = workspaceReservationIdSchema.make(rawOrderId);
  const accessCookie = Cookies.parseHeader(cookie ?? "")[
    getReservationAccessCookieName(orderId)
  ];
  return { orderId, locale, accessCookie };
});

/** Any failure but a refusal the client acts on reads as unavailable. */
const unavailable = (code: string) => (cause: { readonly _tag: string }) =>
  Effect.logWarning("Reservation invitation call failed", {
    code,
    errorTag: cause._tag,
  }).pipe(Effect.andThen(Effect.fail(new ReservationInvitationUnavailable())));

/**
 * The website's invitee handlers over the given reservation Layers. Each call
 * authorizes the caller as the customer API does, reading the signed-in
 * account from the caller's session cookie and the order's access capability
 * from its access cookie.
 */
export const reservationInviteeRpcHandlersOver = (
  reservations: Pick<
    CustomerReservationServiceLayers,
    "authorization" | "invitationAdd" | "invitationResend"
  >
) =>
  ReservationInviteeRpcs.toLayer(
    Effect.gen(function* () {
      const readCustomer = yield* rpcCustomerAuthentication;
      const authorization = Effect.gen(function* () {
        const caller = yield* Caller;
        return reservations.authorization.pipe(
          Layer.provide(
            Layer.succeed(CustomerAuthentication, {
              currentUser: readCustomer.pipe(
                Effect.provideService(Caller, caller)
              ),
            })
          )
        );
      });
      return ReservationInviteeRpcs.of({
        "ReservationInvitees.add": Effect.fnUntraced(
          function* ({ orderId: rawOrderId, emails }) {
            const order = yield* callerOrder(rawOrderId);
            const authorized = yield* authorization;
            return yield* addAuthorizedReservationInvitees({
              ...order,
              emails,
            }).pipe(
              Effect.provide(
                Layer.merge(reservations.invitationAdd, authorized)
              ),
              Effect.map(({ added }) => ({ status: "added" as const, added })),
              Effect.catchTag("InvitationAddRefused", ({ refusal }) =>
                Effect.succeed({
                  status: "refused" as const,
                  reason: refusal.reason,
                })
              )
            );
          },
          (effect) =>
            collectCacheInvalidation(effect).pipe(
              Effect.catch(unavailable("reservation.invitation.add-failed"))
            )
        ),
        "ReservationInvitees.resend": Effect.fnUntraced(
          function* ({ orderId: rawOrderId, inviteeId }) {
            const order = yield* callerOrder(rawOrderId);
            const authorized = yield* authorization;
            return yield* resendAuthorizedReservationInvitation({
              ...order,
              inviteeId: reservationInviteeIdSchema.make(inviteeId),
            }).pipe(
              Effect.provide(
                Layer.merge(reservations.invitationResend, authorized)
              ),
              Effect.map(({ resendAvailableAt }) => ({
                status: "sent" as const,
                resendAvailableAt: resendAvailableAt.toString(),
              })),
              Effect.catchTag("InvitationResendRefused", (refused) =>
                refused.refusal.reason === "cooldown"
                  ? Effect.succeed({
                      status: "cooldown" as const,
                      retryAt: refused.refusal.retryAt.toString(),
                    })
                  : Effect.fail(refused)
              )
            );
          },
          (effect) =>
            collectCacheInvalidation(effect).pipe(
              Effect.catch(unavailable("reservation.invitation.resend-failed"))
            )
        ),
      });
    })
  );

/** The website's invitee handlers over the API container's reservation Layers. */
export const ReservationInviteeRpcHandlers = Layer.unwrap(
  Effect.gen(function* () {
    return reservationInviteeRpcHandlersOver(yield* CustomerReservationLayers);
  })
).pipe(Layer.provide(CustomerReservationContainerLayers));
