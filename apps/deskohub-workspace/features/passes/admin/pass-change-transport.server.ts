import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { changePass } from "@deskohub/workspace-backend/features/passes/admin/change-pass";
import { listHeldPassChanges } from "@deskohub/workspace-backend/features/passes/admin/held-pass-changes";
import { PassChangeAdministration as PassChanges } from "@deskohub/workspace-backend/features/passes/admin/pass-change-administration.service";
import { listUnreleasedPasses } from "@deskohub/workspace-backend/features/passes/admin/unreleased-passes";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { PassReservationCancellerLive } from "@/features/administration/pass-reservation-canceller";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import {
  orWhenUnsupported,
  withAdministrationTransport,
} from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import { CoworkPassesReleaseGateForRun } from "../backend/cowork-passes-release-gate";
import type { passActionInputSchema } from "./pass-action-input";
import { PassChangeRefused } from "./pass-change-records";

const heldPassChangeServices = Layer.merge(
  WorkspaceDatabase.Default,
  WorkspaceDotyposLayer
);

/** Held-up pass changes, wired to the workspace app's adapters. */
export class PassChangeAdministration extends PassChanges {
  static Live = this.Default.pipe(Layer.provide(heldPassChangeServices));
}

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
 * Changes a pass on the Workspace backend. A change it refuses keeps its
 * reason.
 */
export const changeAdministrationPassFromBackend = (
  client: Pick<WorkspaceRpcClient, "changeAdministrationPass">,
  locale: SupportedLocale,
  input: typeof passActionInputSchema.Type
) =>
  client
    .changeAdministrationPass({ ...input, locale })
    .pipe(
      Effect.catchTag("AdminPassChangeRefused", ({ reason }) =>
        Effect.fail(new PassChangeRefused({ reason }))
      )
    );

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
    (client) => changeAdministrationPassFromBackend(client, locale, input)
  );

/** Reads held-up pass changes from the Workspace backend. */
export const listAdministrationHeldPassChangesFromBackend = (
  client: WorkspaceRpcClient
) => client.listAdministrationHeldPassChanges();

/** Reads ended passes with remaining bookings from the Workspace backend. */
export const listAdministrationUnreleasedPassesFromBackend = (
  client: WorkspaceRpcClient
) => client.listAdministrationUnreleasedPasses();

/** The pass changes held up now. Never waits for Dotypos. */
export const listAdministrationHeldPassChanges = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    listHeldPassChanges().pipe(Effect.provide(WorkspaceDatabase.Default)),
    listAdministrationHeldPassChangesFromBackend
  ).pipe(orWhenUnsupported({ total: 0, changes: [] }));

/** The ended passes that still have bookings, with their dates in Dotypos. */
export const listAdministrationUnreleasedPasses = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    listUnreleasedPasses().pipe(Effect.provide(heldPassChangeServices)),
    listAdministrationUnreleasedPassesFromBackend
  ).pipe(orWhenUnsupported({ total: 0, passes: [] }));
