import type { DotyposService } from "@deskohub/dotypos";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import {
  AdminPassChangeRefused,
  AdminPassesRpcs,
  AdminPassesUnavailable,
  AdminPassWithdrawalNotFound,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { answerUnavailable } from "../../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../../shared/cache-invalidation";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { RequireAdministratorLive } from "../../account/auth/rpc-session";
import type { AdministrationActionLog } from "../../admin-cli/administration-action-log.service";
import { recordAdministrationAction } from "../../admin-cli/administration-action-record";
import {
  reservationAdministration,
  reservationWithdrawalSettlement,
} from "../../administration/admin-reservation-writes";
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
import { PassWithdrawalAdministration } from "./pass-withdrawal-administration.service";
import {
  listHeldPassWithdrawalSummaries,
  PassWithdrawalNotFoundError,
} from "./pass-withdrawals";

/** Storage and Dotypos failures, and defects, read as the passes being unavailable. */
const unavailableUnlessAnswered = answerUnavailable(
  () => new AdminPassesUnavailable()
);

type PassChangeServices = Effect.Services<ReturnType<typeof changePass>>;

/**
 * The pass administration handlers over whichever Dotypos-backed sources and
 * pass-change services the caller provides. Each call builds its own, so a
 * process without Dotypos or queue configuration still starts and answers
 * those calls as unavailable.
 */
export const adminPassesRpcHandlersOver = <E, R, CE, CR, WE, WR>(
  sources: Layer.Layer<AdministrationCustomerDirectory | DotyposService, E, R>,
  changes: Layer.Layer<
    Exclude<PassChangeServices, CurrentAdministrator | WorkspaceDatabase>,
    CE,
    CR
  >,
  withdrawals: Layer.Layer<
    PassWithdrawalAdministration | AdministrationActionLog,
    WE,
    WR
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
        answerUnavailable(
          () => new AdminPassesUnavailable(),
          (failure) =>
            failure instanceof PassChangeRefused
              ? new AdminPassChangeRefused({ reason: failure.reason })
              : undefined
        )
      ),
      "AdminPasses.listHeldWithdrawals": () =>
        listHeldPassWithdrawalSummaries().pipe(unavailableUnlessAnswered),
      "AdminPasses.retryWithdrawal": ({ passId }) =>
        recordAdministrationAction(
          "administration.retryPassWithdrawal",
          Effect.flatMap(PassWithdrawalAdministration, ({ retry }) =>
            retry(passId)
          )
        ).pipe(
          Effect.provide(withdrawals),
          collectCacheInvalidation,
          answerUnavailable(
            () => new AdminPassesUnavailable(),
            (failure) =>
              failure instanceof PassWithdrawalNotFoundError
                ? new AdminPassWithdrawalNotFound()
                : undefined
          )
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
    passChangeServices,
    PassWithdrawalAdministration.Default.pipe(
      Layer.provideMerge(reservationWithdrawalSettlement),
      Layer.provide(ContainerDotypos)
    )
  ),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
