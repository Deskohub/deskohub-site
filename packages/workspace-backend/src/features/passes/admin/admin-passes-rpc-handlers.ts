import type { DotyposService } from "@deskohub/dotypos";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import {
  AdminPassChangeRefused,
  AdminPassesRpcs,
  AdminPassesUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { RequireAdministratorLive } from "../../account/auth/rpc-session";
import { reservationAdministration } from "../../administration/admin-reservation-writes";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import { passReservationCancellerOver } from "../../administration/pass-reservation-cancellation";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { CurrentAdministrator } from "../../administrators/backend/current-administrator";
import { StandaloneFeatureFlagSourcesLayer } from "../../feature-flags/backend/standalone-feature-flag-sources";
import { GoogleCalendarWorkspaceLimitationsService } from "../../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { CoworkPassesReleaseGateForRun } from "../backend/cowork-passes-release-gate";
import { changePass } from "./change-pass";
import { passActionInputSchema } from "./pass-action-input";
import { PassChangeRefused } from "./pass-change-records";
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

type PassChangeServices = Effect.Services<ReturnType<typeof changePass>>;

/**
 * The pass administration handlers over whichever Dotypos-backed sources and
 * pass-change services the caller provides. Each call builds its own, so a
 * process without Dotypos or queue configuration still starts and answers
 * those calls as unavailable.
 */
export const adminPassesRpcHandlersOver = <E, R, CE, CR>(
  sources: Layer.Layer<AdministrationCustomerDirectory | DotyposService, E, R>,
  changes: Layer.Layer<
    Exclude<PassChangeServices, CurrentAdministrator | WorkspaceDatabase>,
    CE,
    CR
  >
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
      "AdminPasses.changePass": Effect.fn("AdminPasses.changePass")(
        function* ({ locale, ...payload }) {
          const { actor } = yield* CurrentAdministrationCaller;
          const input = yield* Schema.decodeUnknownEffect(
            passActionInputSchema
          )(payload);
          return yield* changePass(input, locale).pipe(
            Effect.provide(changes),
            Effect.provideService(CurrentAdministrator, actor)
          );
        },
        // A refused change keeps its reason across the wire; anything else
        // reads as the passes being unavailable.
        Effect.mapError((error) =>
          error instanceof PassChangeRefused
            ? new AdminPassChangeRefused({ reason: error.reason })
            : new AdminPassesUnavailable()
        ),
        Effect.catchDefect(() => Effect.fail(new AdminPassesUnavailable()))
      ),
    })
  );
};

/**
 * What a pass change reaches: the release decision, Dotypos, the calendar,
 * and the reservation administration for released bookings.
 */
const passChangeServices = Layer.mergeAll(
  CoworkPassesReleaseGateForRun.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  ),
  GoogleCalendarWorkspaceLimitationsService.Live,
  WorkspaceReservationRepository.Default,
  passReservationCancellerOver(reservationAdministration)
).pipe(
  Layer.provideMerge(
    Layer.merge(ContainerDotypos, WorkspaceDatabaseAdvisoryLock.Default)
  )
);

/**
 * The pass administration handlers and the administrator gate they run
 * behind, which reads the grant from the database on every call.
 */
export const AdminPassesRpcHandlers = Layer.mergeAll(
  adminPassesRpcHandlersOver(
    AdministrationCustomerDirectory.Default.pipe(
      Layer.provideMerge(ContainerDotypos)
    ),
    passChangeServices
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
