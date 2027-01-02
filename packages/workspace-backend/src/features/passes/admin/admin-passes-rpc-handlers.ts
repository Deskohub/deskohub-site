import type { DotyposService } from "@deskohub/dotypos";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import {
  AdminPassChangeRefused,
  AdminPassesRpcs,
  AdminPassesUnavailable,
  AdminPassWithdrawalNotFound,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Layer, Option, Schema } from "effect";
import type { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { answerUnavailable } from "../../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../../shared/cache-invalidation";
import { containerCalendarLimitations } from "../../../shared/container-availability-inventory";
import { ContainerGoogleCalendar } from "../../../shared/container-calendar";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { RequireAdministratorDefault } from "../../account/auth/rpc-session";
import {
  reservationAdministration,
  reservationWithdrawalSettlement,
} from "../../administration/admin-reservation-writes";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import { passReservationCancellerOver } from "../../administration/pass-reservation-cancellation";
import { CurrentAdministrator } from "../../administrators/backend/current-administrator";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { CoworkPassesReleaseGate } from "../backend/cowork-passes-release-gate";
import { changePass } from "./change-pass";
import { listHeldPassChanges } from "./held-pass-changes";
import { readAdminPassWithActions } from "./pass-action-data";
import { passActionInputSchema } from "./pass-action-input";
import {
  installedPassViewsOpen,
  passRelease,
} from "./pass-administration-release";
import { PassChangeRefused } from "./pass-change-records";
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
import { listUnreleasedPasses } from "./unreleased-passes";

/** Storage and Dotypos failures, and defects, read as the passes being unavailable. */
const unavailableUnlessAnswered = answerUnavailable(
  () => new AdminPassesUnavailable()
);

class PassViewsClosed extends Data.TaggedError("PassViewsClosed") {}

type PassChangeServices = Effect.Services<ReturnType<typeof changePass>>;

/**
 * The pass administration handlers over whichever Dotypos-backed sources and
 * pass-change services the caller provides. Each call builds its own, so a
 * process without Dotypos or queue configuration still starts and answers
 * those calls as unavailable.
 */
export const adminPassesRpcHandlersOver = <RR, E, R, CE, CR, WE, WR>(
  release: Layer.Layer<CoworkPassesReleaseGate, never, RR>,
  sources: Layer.Layer<AdministrationCustomerDirectory | DotyposService, E, R>,
  changes: Layer.Layer<
    Exclude<PassChangeServices, CurrentAdministrator | WorkspaceDatabase>,
    CE,
    CR
  >,
  withdrawals: Layer.Layer<PassWithdrawalAdministration, WE, WR>
) => {
  const withSources = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
    unavailableUnlessAnswered(Effect.provide(effect, sources));
  const passViews = installedPassViewsOpen(release).pipe(
    Effect.filterOrFail(
      (open) => open !== false,
      () => new PassViewsClosed()
    ),
    unavailableUnlessAnswered
  );
  const requirePassViews = <A, E2, R2>(read: Effect.Effect<A, E2, R2>) =>
    Effect.andThen(passViews, read);
  return AdminPassesRpcs.toLayer(
    AdminPassesRpcs.of({
      // The navigation asks only for the release decision. It does not open the staff inbox.
      "AdminPasses.getAvailability": () =>
        CoworkPassesReleaseGate.isOpen.pipe(
          Effect.provide(release),
          unavailableUnlessAnswered
        ),
      "AdminPasses.listPasses": (input) =>
        listAdminPasses(input).pipe(withSources, requirePassViews),
      "AdminPasses.getPass": ({ passId }) =>
        readAdminPassWithActions(passId).pipe(
          Effect.provide(release),
          Effect.map(
            Option.match({
              onNone: () => ({ kind: "absent" as const }),
              onSome: (pass) => ({ kind: "found" as const, pass }),
            })
          ),
          withSources,
          requirePassViews
        ),
      "AdminPasses.listCustomerPasses": ({ customerId }) =>
        readAdminCustomerPasses(customerId).pipe(withSources, requirePassViews),
      "AdminPasses.listReservationPassLinks": ({ reservationIds }) =>
        readReservationPassLinks(reservationIds).pipe(
          Effect.map((links) =>
            [...links].map(([reservationId, link]) => ({
              reservationId,
              ...link,
            }))
          ),
          unavailableUnlessAnswered,
          requirePassViews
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
      // Held-up changes are answered while passes are closed too: staff still
      // have to settle them.
      "AdminPasses.listHeldChanges": () =>
        listHeldPassChanges().pipe(withSources),
      "AdminPasses.listUnreleased": () =>
        listUnreleasedPasses().pipe(withSources),
      "AdminPasses.listHeldWithdrawals": () =>
        listHeldPassWithdrawalSummaries().pipe(unavailableUnlessAnswered),
      "AdminPasses.retryWithdrawal": ({ passId }) =>
        Effect.flatMap(PassWithdrawalAdministration, ({ retry }) =>
          retry(passId)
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
  passRelease,
  containerCalendarLimitations(ContainerGoogleCalendar),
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
    passRelease,
    AdministrationCustomerDirectory.Default.pipe(
      Layer.provideMerge(ContainerDotypos)
    ),
    passChangeServices,
    PassWithdrawalAdministration.Default.pipe(
      Layer.provide(reservationWithdrawalSettlement),
      Layer.provide(ContainerDotypos)
    )
  ),
  RequireAdministratorDefault
);
