import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import {
  AdminReservationExportUnavailable,
  AdminReservationsRpcs,
  AdminReservationsUnavailable,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { RestoredInvoicePlans } from "../accounting/backend/restored-invoice-plan";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { paymentAdministrationPerCall } from "./admin-payments-rpc-handlers";
import { getAdministrationReservationOverview } from "./administration-overview-reads";
import { AdministrationReservationReads } from "./administration-reservation-reads.service";
import {
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "./posthog-reservation-history";

/** PostHog history settings, each optional: without them history reads as unavailable. */
export const postHogHistoryConfig = Layer.effect(
  PostHogHistoryRuntimeConfig,
  Effect.gen(function* () {
    const optional = (name: string) =>
      Config.option(Config.String(name)).pipe(
        Config.map(Option.getOrUndefined)
      );
    const { apiKey, host, projectId, stage, vercelEnvironment, serviceName } =
      yield* Config.all({
        apiKey: optional("POSTHOG_API_KEY"),
        host: optional("POSTHOG_API_HOST"),
        projectId: Config.option(
          Config.schema(PostHogProjectId, "POSTHOG_PROJECT_ID")
        ).pipe(Config.map(Option.getOrUndefined)),
        // The stage the container serves, else Vercel's, as telemetry names it.
        stage: Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
          Config.withDefault("")
        ),
        vercelEnvironment: Config.String("VERCEL_ENV").pipe(
          Config.withDefault("")
        ),
        serviceName: Config.String("POSTHOG_SERVICE_NAME").pipe(
          Config.withDefault("deskohub-workspace")
        ),
      });
    return {
      environment: stage || vercelEnvironment || "development",
      serviceName,
      ...(apiKey !== undefined && { apiKey }),
      ...(host !== undefined && { host }),
      ...(projectId !== undefined && { projectId }),
    };
  })
);

/** Everything the reads need beyond the database, built on each call. */
export const administrationReservationReadSources =
  AdministrationReservationReads.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        PostHogReservationHistory.Default.pipe(
          Layer.provide(
            Layer.merge(postHogHistoryConfig, FetchHttpClient.layer)
          )
        ),
        paymentAdministrationPerCall,
        ReservationAuthorDirectory.Default,
        WorkspaceReservationRepository.Default,
        RestoredInvoicePlans.Default.pipe(
          Layer.provide(
            AccountingStorage.Default.pipe(
              Layer.provide(AccountingSnapshotKeyService.Default)
            )
          )
        )
      )
    ),
    Layer.provide(ContainerDotypos)
  );

/** Storage, Dotypos and configuration failures, and defects, read as unavailable. */
const unavailableUnlessAnswered = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError(() => new AdminReservationsUnavailable()),
    Effect.catchDefect(() => Effect.fail(new AdminReservationsUnavailable()))
  );

/**
 * The reservation administration read handlers over whichever reads the
 * caller provides. Each call builds its own reads, so a process without
 * Dotypos or PostHog configuration still starts and answers these calls as
 * unavailable.
 */
export const adminReservationsRpcHandlersOver = <E, R>(
  sources: Layer.Layer<AdministrationReservationReads, E, R>
) => {
  const withReads = <A, E2, R2>(
    read: (
      reads: AdministrationReservationReads["Service"]
    ) => Effect.Effect<A, E2, R2>
  ) =>
    unavailableUnlessAnswered(
      Effect.provide(
        Effect.flatMap(AdministrationReservationReads, read),
        sources
      )
    );
  return AdminReservationsRpcs.toLayer(
    AdminReservationsRpcs.of({
      "AdminReservations.getOverview": () =>
        withReads((reads) =>
          Effect.flatMap(reads.loadOverviewSource(), reads.loadOverview)
        ),
      "AdminReservations.getReservationOverview": () =>
        withReads((reads) =>
          Effect.map(
            reads.loadOverviewSource(),
            getAdministrationReservationOverview
          )
        ),
      "AdminReservations.countReservationsNeedingRefund": () =>
        withReads((reads) => reads.countReservationsNeedingRefund()),
      "AdminReservations.getReservationActivity": () =>
        withReads((reads) => reads.loadReservationActivity()),
      "AdminReservations.listReservations": (input) =>
        withReads((reads) => reads.listReservations(input)),
      "AdminReservations.exportReservations": (input) =>
        Effect.flatMap(AdministrationReservationReads, (reads) =>
          reads.exportReservations(input)
        ).pipe(
          Effect.provide(sources),
          Effect.mapError((error) =>
            error instanceof AdministrationListSourceUnavailableError
              ? new AdminReservationExportUnavailable()
              : new AdminReservationsUnavailable()
          ),
          Effect.catchDefect(() =>
            Effect.fail(new AdminReservationsUnavailable())
          )
        ),
      "AdminReservations.getReservation": ({ reservationId }) =>
        withReads((reads) => reads.loadReservation(reservationId)),
      "AdminReservations.getReservationProduct": ({ reservationId }) =>
        withReads((reads) => reads.loadReservationProduct(reservationId)),
      "AdminReservations.findReservationId": ({ identifier }) =>
        withReads((reads) => reads.findReservationId(identifier)),
      "AdminReservations.listBookings": (input) =>
        withReads((reads) => reads.listBookings(input)),
      "AdminReservations.getBooking": ({ bookingId }) =>
        withReads((reads) => reads.loadBooking(bookingId)),
      "AdminReservations.getBookingBreadcrumb": ({ bookingId }) =>
        withReads((reads) => reads.loadBookingBreadcrumb(bookingId)),
    })
  );
};

/**
 * The reservation administration read handlers and the administrator gate
 * they run behind, which reads the grant from the database on every call.
 */
export const AdminReservationsRpcHandlers = Layer.mergeAll(
  adminReservationsRpcHandlersOver(administrationReservationReadSources),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
