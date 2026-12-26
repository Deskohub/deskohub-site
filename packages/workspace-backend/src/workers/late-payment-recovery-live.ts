import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { AccountingStorage } from "../features/accounting/accounting-storage";
import { UnpaidHoldRelease } from "../features/checkout/backend/holds/unpaid-hold-release.service";
import { LatePaymentMoneyService } from "../features/checkout/backend/payment/late-payment-money.service";
import { LatePaymentRecoveryService } from "../features/checkout/backend/payment/late-payment-recovery.service";
import { FioPaymentSettlementRepository } from "../features/checkout/backend/repositories/fio-payment-settlement.repository";
import { LatePaymentRecoveryRepository } from "../features/checkout/backend/repositories/late-payment-recovery.repository";
import { WorkspaceTableAssignmentService } from "../features/checkout/backend/reservation/workspace-table-assignment.service";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../features/passes/backend/cowork-passes-release-gate";
import { AvailabilityClaims } from "../features/reservation/backend/availability-claims";
import { AdvisoryAvailabilityInventory } from "../features/reservation/backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "../features/reservation/backend/google-calendar-workspace-limitations.service";
import {
  AvailabilityGates,
  WorkspaceAvailabilityLive,
} from "../features/reservation/backend/workspace-availability.service";
import { WorkspaceReservationRepository } from "../features/reservation/backend/workspace-reservation.repository";
import { OpenSpaceTableMoves } from "../features/team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "../features/team-table/backend/team-table-hold-claims";
import { TeamTableInventory } from "../features/team-table/backend/team-table-inventory";
import { TeamTableReleaseGate } from "../features/team-table/backend/team-table-release-gate";
import { TeamTableReleaseGateForRun } from "../features/team-table/backend/team-table-release-gate-run";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../shared/container-calendar";
import { ContainerDotypos } from "../shared/container-dotypos";
import { WorkerPaymentProviders } from "./payment-provider";

const database = WorkspaceDatabase.Default;

const reservations = WorkspaceReservationRepository.Default.pipe(
  Layer.provide(database)
);

/** Release gates decided once per run from PostHog, read without Next.js. */
const releaseGates = Layer.merge(
  CoworkPassesReleaseGateForRun,
  TeamTableReleaseGateForRun
).pipe(Layer.provide(StandaloneFeatureFlagSourcesLayer));

const availabilityGates = Layer.effect(
  AvailabilityGates,
  Effect.gen(function* () {
    const coworkPasses = yield* Effect.serviceOption(CoworkPassesReleaseGate);
    const teamTable = yield* Effect.serviceOption(TeamTableReleaseGate);
    return {
      coworkPasses: Option.match(coworkPasses, {
        onNone: () => Effect.succeed(false),
        onSome: (gate) => gate.isOpen,
      }),
      teamTable: Option.match(teamTable, {
        onNone: () => Effect.succeed(false),
        onSome: (gate) => gate.isOpen,
      }),
    };
  })
);

const calendarLimitations =
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(
      Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
    )
  );

/**
 * Availability read straight from Dotypos, Google Calendar, and the
 * database: the worker is the backend, so it never reads the Vercel
 * deployment's shared inventory cache.
 */
const availability = WorkspaceAvailabilityLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      availabilityGates,
      AdvisoryAvailabilityInventory.Provider.pipe(
        Layer.provide(calendarLimitations)
      ),
      AvailabilityClaims.Default,
      TeamTableInventory.Default,
      calendarLimitations
    )
  ),
  Layer.provide(Layer.mergeAll(releaseGates, reservations, database))
);

const repositories = Layer.mergeAll(
  LatePaymentRecoveryRepository.Default.pipe(
    Layer.provide(FioPaymentSettlementRepository.Default)
  ),
  reservations
).pipe(Layer.provide(database));

const dotyposWork = Layer.mergeAll(
  UnpaidHoldRelease.Default,
  WorkspaceTableAssignmentService.Default,
  TeamTableHoldClaims.Default,
  OpenSpaceTableMoves.Default
).pipe(
  Layer.provide(
    Layer.mergeAll(
      reservations,
      database,
      WorkspaceDatabaseAdvisoryLock.Default,
      releaseGates
    )
  )
);

/**
 * The late-payment recovery service over the worker's database, Dotypos, Nexi,
 * Google Calendar, accounting records, and PostHog release gates. Its only
 * open requirement is the reservation fulfillment the caller provides. Every
 * provider reads its configuration when the layer is built, so build it per
 * message.
 */
export const LatePaymentRecoveryWorkerLive =
  LatePaymentRecoveryService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        repositories,
        LatePaymentMoneyService.Default.pipe(
          Layer.provide(WorkerPaymentProviders),
          Layer.provide(database)
        ),
        AccountingStorage.Live,
        availability,
        dotyposWork,
        WorkspaceDatabaseAdvisoryLock.Default
      )
    ),
    Layer.provide(ContainerDotypos)
  );
