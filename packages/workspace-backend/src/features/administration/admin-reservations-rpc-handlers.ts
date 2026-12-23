import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { AdministrationInvoiceId } from "@deskohub/workspace-admin-api";
import { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import {
  AdminReservationAccessRefused,
  AdminReservationExportUnavailable,
  AdminReservationMutationRefused,
  AdminReservationsRpcs,
  AdminReservationsUnavailable,
  AdminReservationWithdrawalNotFound,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { RestoredInvoicePlans } from "../accounting/backend/restored-invoice-plan";
import type { AdministrationActionLog } from "../admin-cli/administration-action-log.service";
import { recordAdministrationAction } from "../admin-cli/administration-action-record";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import type { WithdrawalService } from "../withdrawal/backend/withdrawal.service";
import { paymentAdministrationPerCall } from "./admin-payments-rpc-handlers";
import {
  reservationAccessAdministration,
  reservationAdministration,
  reservationWithdrawalSettlement,
} from "./admin-reservation-writes";
import { getAdministrationReservationOverview } from "./administration-overview-reads";
import { currentAdministrationProvenance } from "./administration-provenance";
import { AdministrationReservationReads } from "./administration-reservation-reads.service";
import {
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "./posthog-reservation-history";
import {
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
} from "./reservation-access-administration.service";
import {
  ReservationAdministrationError,
  ReservationAdministrationService,
} from "./reservation-administration.service";
import {
  ReservationWithdrawalNotFoundError,
  retryReservationWithdrawal,
} from "./reservation-withdrawal-settlement";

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

/** The services behind the reservation writes, each built on every call. */
export type AdminReservationWrites<E, R> = {
  readonly administration: Layer.Layer<ReservationAdministrationService, E, R>;
  readonly access: Layer.Layer<ReservationAccessAdministration, E, R>;
  readonly withdrawals: Layer.Layer<
    WithdrawalService | AdministrationActionLog,
    E,
    R
  >;
};

/** A refused cancellation or restore keeps its code and reason across the wire. */
const toMutationRefused = (error: ReservationAdministrationError) =>
  new AdminReservationMutationRefused({
    code: error.code,
    reason: error.reason,
    ...(error.refundedPayment !== undefined && {
      refundedPayment: error.refundedPayment,
    }),
  });

/**
 * The reservation administration handlers over whichever reads and write
 * services the caller provides. Each call builds its own services, so a
 * process without Dotypos, PostHog or provider configuration still starts
 * and answers these calls as unavailable. The acting administrator and
 * source come from the gate, never from the payload.
 */
export const adminReservationsRpcHandlersOver = <E, R, WE, WR>(
  sources: Layer.Layer<AdministrationReservationReads, E, R>,
  writes: AdminReservationWrites<WE, WR>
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
  /**
   * A cancellation or restore over the call's own administration, with the
   * cache tags its writes staled. A refusal keeps its code and reason.
   */
  const withAdministration = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
    effect.pipe(
      Effect.provide(writes.administration),
      collectCacheInvalidation,
      Effect.mapError((error) =>
        error instanceof ReservationAdministrationError
          ? toMutationRefused(error)
          : new AdminReservationsUnavailable()
      ),
      Effect.catchDefect(() => Effect.fail(new AdminReservationsUnavailable()))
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
      "AdminReservations.countReservationsNeedingAttention": () =>
        withReads((reads) => reads.countReservationsNeedingAttention()),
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
      "AdminReservations.cancelReservation": Effect.fn(
        "AdminReservations.cancelReservation"
      )(function* ({ reservationId, ...input }) {
        const { actor, source } = yield* currentAdministrationProvenance;
        const administration = yield* ReservationAdministrationService;
        const result = yield* administration.cancel({
          ...input,
          reservationId,
          actor: { source, administrator: actor },
        });
        return {
          ...result,
          invoice:
            result.invoice === null
              ? null
              : {
                  ...result.invoice,
                  invoiceId: AdministrationInvoiceId.make(
                    result.invoice.invoiceId
                  ),
                },
        };
      }, withAdministration),
      "AdminReservations.restoreReservation": Effect.fn(
        "AdminReservations.restoreReservation"
      )(function* ({ reservationId, ...input }) {
        const { actor, source } = yield* currentAdministrationProvenance;
        const administration = yield* ReservationAdministrationService;
        const result = yield* administration.restore({
          ...input,
          reservationId,
          actor: { source, administrator: actor },
        });
        return {
          ...result,
          invoice:
            result.invoice === null
              ? null
              : {
                  ...result.invoice,
                  invoiceId:
                    result.invoice.invoiceId === null
                      ? null
                      : AdministrationInvoiceId.make(result.invoice.invoiceId),
                },
        };
      }, withAdministration),
      "AdminReservations.settleWithdrawal": ({ reservationId }) =>
        recordAdministrationAction(
          "administration.retryReservationWithdrawal",
          retryReservationWithdrawal(reservationId)
        ).pipe(
          Effect.provide(writes.withdrawals),
          collectCacheInvalidation,
          Effect.mapError((error) =>
            error instanceof ReservationWithdrawalNotFoundError
              ? new AdminReservationWithdrawalNotFound()
              : new AdminReservationsUnavailable()
          ),
          Effect.catchDefect(() =>
            Effect.fail(new AdminReservationsUnavailable())
          )
        ),
      "AdminReservations.mutateAccess": ({ reservationId, mutation }) =>
        Effect.flatMap(ReservationAccessAdministration, (administration) =>
          administration.mutate({ ...mutation, reservationId })
        ).pipe(
          Effect.map((grant) => ({ grantState: grant.state })),
          Effect.provide(writes.access),
          collectCacheInvalidation,
          Effect.mapError((error) =>
            error instanceof ReservationAccessAdministrationError
              ? new AdminReservationAccessRefused({ reason: error.reason })
              : new AdminReservationsUnavailable()
          ),
          Effect.catchDefect(() =>
            Effect.fail(new AdminReservationsUnavailable())
          )
        ),
    })
  );
};

/**
 * The reservation administration handlers and the administrator gate they
 * run behind, which reads the grant from the database on every call.
 */
export const AdminReservationsRpcHandlers = Layer.mergeAll(
  adminReservationsRpcHandlersOver(administrationReservationReadSources, {
    administration: reservationAdministration,
    access: reservationAccessAdministration,
    withdrawals: reservationWithdrawalSettlement,
  }),
  RequireAdministratorLive.pipe(Layer.provide(AccountRoleGrants.Default))
);
