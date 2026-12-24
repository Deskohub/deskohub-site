import { DotyposService } from "@deskohub/dotypos";
import { isCustomerAccountRefusal } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  ReservationAccessRpcs,
  type ReservationAccessState,
  ReservationAccessUnavailable,
  type UnlimitedAccessState,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Redacted } from "effect";
import { Cookies } from "effect/http";
import { answerFailure } from "../../shared/answer-unavailable";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { ContainerIgloohome } from "../../shared/container-igloohome";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { rpcCustomerAuthentication } from "../account/backend/rpc-customer-authentication";
import { requireVerifiedIdentity } from "../account/backend/verified-account-identity";
import { WorkspaceCheckoutAccessCodeService } from "../checkout/backend/access-code.service";
import { findOrderKind } from "../order/backend/order-kind";
import { loadUnlimitedAccess } from "../passes/backend/unlimited-access";
import { getUnlimitedAccessCookieName } from "../passes/backend/unlimited-access-capability";
import { ReservationAccessRepository } from "../reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../reservation-access/backend/reservation-access.service";
import { ReservationInviteeEmailKeys } from "../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { callerAccessCookie } from "./backend/caller-access-cookie";
import { makeReservationAccessAuthorization } from "./backend/read-access-authorization";
import {
  makeReservationAccessReader,
  type ReservationAccessViewModel,
} from "./backend/reservation-access-reader";
import { getReservationInvitationCookieName } from "./backend/reservation-invitation-capability";
import {
  findWorkspaceReservationById,
  isWorkspaceReservationWithdrawn,
} from "./backend/workspace-reservation-lookup";

const accessCodes = ReservationAccessService.Default.pipe(
  Layer.provide(
    Layer.merge(
      ReservationAccessRepository.WithSecureRandom,
      ContainerIgloohome
    )
  )
);

const inviteeKeys = ReservationInviteeEmailKeys.OverSealedStateKeys.pipe(
  Layer.provide(
    Layer.unwrap(
      Config.Redacted("CHECKOUT_PAY_STATE_KEYS").pipe(
        Effect.map((configured) =>
          SealedStateKeys.fromConfiguration(Redacted.value(configured))
        )
      )
    )
  )
);

const reservationAccessDependencies = Layer.mergeAll(
  CustomerDotyposAdapter.Default,
  CustomerAccountSections.Default,
  ReviewAccounts.Default,
  WorkspaceCheckoutAccessCodeService.Default.pipe(Layer.provide(accessCodes)),
  inviteeKeys
).pipe(
  Layer.provideMerge(ContainerDotypos),
  Layer.provideMerge(CustomerAccountLinkRepository.Default)
);

const safeAccessFailure = answerFailure(
  () => new ReservationAccessUnavailable(),
  isCustomerAccountRefusal
);

const toReservationAccessState = (
  view: ReservationAccessViewModel
): typeof ReservationAccessState.Type => {
  switch (view.state) {
    case "available":
      return {
        ...view,
        accessStartsAt: view.accessStartsAt.toString(),
        accessEndsAt: view.accessEndsAt.toString(),
      };
    case "upcoming": {
      const { viewer, teamTable, accessDays, bookedBy } = view;
      return {
        state: "unavailable",
        reason: "reservation-state",
        ...(viewer === "invitee" && { viewer }),
        ...(teamTable && { teamTable }),
        upcoming: {
          codeShownFrom: view.codeShownFrom.toString(),
          accessStartsAt: view.accessStartsAt.toString(),
          accessEndsAt: view.accessEndsAt.toString(),
          ...(accessDays && { accessDays }),
          ...(bookedBy && { bookedBy }),
        },
      };
    }
    default:
      return view;
  }
};

export const ReservationAccessRpcHandlers = ReservationAccessRpcs.toLayer(
  Effect.gen(function* () {
    const readCustomer = yield* rpcCustomerAuthentication;
    return ReservationAccessRpcs.of({
      "ReservationAccess.state": Effect.fn("ReservationAccess.state")(
        function* ({ orderId: rawOrderId }) {
          const caller = yield* Caller;
          const orderId = workspaceReservationIdSchema.make(rawOrderId);
          if ((yield* findOrderKind(orderId)) === "pass-purchase") {
            return { state: "pass-purchase" as const };
          }
          const cookies = Cookies.parseHeader(caller.cookie ?? "");
          const currentUser = readCustomer.pipe(
            Effect.provideService(Caller, caller)
          );
          const requireActive = currentUser.pipe(
            Effect.flatMap(requireVerifiedIdentity)
          );
          const view = yield* Effect.gen(function* () {
            const authorizeViewer = (yield* makeReservationAccessAuthorization)(
              requireActive
            );
            const dotypos = yield* DotyposService;
            const accessCodes = yield* WorkspaceCheckoutAccessCodeService;
            return yield* makeReservationAccessReader({
              authorizeViewer,
              findById: findWorkspaceReservationById,
              isWithdrawn: isWorkspaceReservationWithdrawn,
              dotypos,
              accessCodes,
            }).getAccess({
              orderId,
              locale: caller.locale,
              accessCookie: yield* callerAccessCookie(orderId),
              invitationCookie:
                cookies[getReservationInvitationCookieName(orderId)],
            });
          }).pipe(
            Effect.provide(reservationAccessDependencies),
            Effect.provideService(CustomerAuthentication, { currentUser })
          );
          return toReservationAccessState(view);
        },
        safeAccessFailure
      ),
      "ReservationAccess.unlimitedState": Effect.fn(
        "ReservationAccess.unlimitedState"
      )(function* ({ orderId: rawOrderId }) {
        const caller = yield* Caller;
        const orderId = orderIdSchema.make(rawOrderId);
        const cookies = Cookies.parseHeader(caller.cookie ?? "");
        const view = yield* loadUnlimitedAccess(
          orderId,
          cookies[getUnlimitedAccessCookieName(orderId)],
          readCustomer.pipe(Effect.flatMap(requireVerifiedIdentity))
        ).pipe(Effect.provide(Layer.merge(accessCodes, ContainerDotypos)));
        switch (view.state) {
          case "available":
            return {
              ...view,
              date: view.date.toString(),
              endsAt: view.endsAt.toString(),
            } satisfies typeof UnlimitedAccessState.Type;
          case "closed":
          case "retry":
            return {
              ...view,
              date: view.date.toString(),
            } satisfies typeof UnlimitedAccessState.Type;
          default:
            return view;
        }
      }, safeAccessFailure),
    });
  })
);
