import type { DotyposService } from "@deskohub/dotypos";
import {
  AdminPassesRpcs,
  AdminPassesUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { RequireAdministratorLive } from "../../account/auth/rpc-session";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { readAdminPassView } from "./pass-detail-view";
import {
  listAdminPasses,
  readAdminCustomerPasses,
  readReservationPassLinks,
} from "./pass-reads";

/** Storage and Dotypos failures, and defects, read as the passes being unavailable. */
const unavailableUnlessAnswered = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(() => new AdminPassesUnavailable()),
    Effect.catchDefect(() => Effect.fail(new AdminPassesUnavailable()))
  );

/**
 * The pass administration handlers over whichever Dotypos-backed sources the
 * caller provides. Each call that names customers or desks builds its own
 * sources, so a process without Dotypos configuration still starts and
 * answers those calls as unavailable.
 */
export const adminPassesRpcHandlersOver = <E, R>(
  sources: Layer.Layer<AdministrationCustomerDirectory | DotyposService, E, R>
) => {
  const withSources = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
    unavailableUnlessAnswered(Effect.provide(effect, sources));
  return AdminPassesRpcs.toLayer(
    AdminPassesRpcs.of({
      "AdminPasses.listPasses": (input) =>
        listAdminPasses(input).pipe(withSources),
      "AdminPasses.getPass": ({ passId }) =>
        readAdminPassView(passId).pipe(
          Effect.map(
            Option.match({
              onNone: () => ({ kind: "absent" as const }),
              onSome: (pass) => ({ kind: "found" as const, pass }),
            })
          ),
          withSources
        ),
      "AdminPasses.listCustomerPasses": ({ customerId }) =>
        readAdminCustomerPasses(customerId).pipe(withSources),
      "AdminPasses.listReservationPassLinks": ({ reservationIds }) =>
        readReservationPassLinks(reservationIds).pipe(
          Effect.map((links) =>
            [...links].map(([reservationId, link]) => ({
              reservationId,
              ...link,
            }))
          ),
          unavailableUnlessAnswered
        ),
    })
  );
};

/**
 * The pass administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminPassesRpcHandlers = Layer.mergeAll(
  adminPassesRpcHandlersOver(
    AdministrationCustomerDirectory.Default.pipe(
      Layer.provideMerge(ContainerDotypos)
    )
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
