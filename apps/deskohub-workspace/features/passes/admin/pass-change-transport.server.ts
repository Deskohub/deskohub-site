import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { changePass } from "@deskohub/workspace-backend/features/passes/admin/change-pass";
import { listHeldPassChanges } from "@deskohub/workspace-backend/features/passes/admin/held-pass-changes";
import { PassChangeAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-change-administration.service";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { PassReservationCancellerLive } from "@/features/administration/pass-reservation-canceller";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import { CoworkPassesReleaseGateForRun } from "../backend/cowork-passes-release-gate";
import type { passActionInputSchema } from "./pass-action-input";
import { PassChangeRefused } from "./pass-change-records";

export { PassChangeAdministration };

const passChangeServices = () =>
  Layer.mergeAll(
    CoworkPassesReleaseGateForRun,
    WorkspaceDatabase.Default,
    WorkspaceDatabaseAdvisoryLock.Default,
    WorkspaceDotyposLayer,
    GoogleCalendarWorkspaceLimitationsService.Live,
    WorkspaceReservationRepository.Live,
    PassReservationCancellerLive
  ).pipe(Layer.provide(VercelQueuePublisher));

/**
 * Changes a pass here or on the Workspace backend, as the current
 * administrator. A change the backend refuses keeps its reason, so both
 * places word it the same.
 */
export const changeAdministrationPass = (
  locale: SupportedLocale,
  input: typeof passActionInputSchema.Type
) =>
  withAdministrationTransport(
    locale,
    changePass(input, locale).pipe(Effect.provide(passChangeServices())),
    (client) =>
      client
        .changeAdministrationPass({ ...input, locale })
        .pipe(
          Effect.catchTag("AdminPassChangeRefused", ({ reason }) =>
            Effect.fail(new PassChangeRefused({ reason }))
          )
        )
  );

/** The oldest held-up pass changes, and how many there are. */
export const listAdministrationHeldPassChanges = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    listHeldPassChanges().pipe(Effect.provide(WorkspaceDatabase.Default)),
    (client) => client.listAdministrationHeldPassChanges()
  );
