import { NetworkError, NexiService } from "@deskohub/nexi";
import { Context, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDotyposLayer } from "../../shared/backend/config/dotypos.config";
import { WorkspaceNexiLayer } from "../../shared/backend/config/nexi.config";
import {
  postHogManagementConnection,
  postHogRuntimeConfig,
} from "../../shared/backend/config/posthog.config";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting/accounting-storage";
import { RestoredInvoicePlans } from "../accounting/backend/restored-invoice-plan";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { makeAdministrationBookingReads } from "./administration-booking-reads";
import { makeAdministrationOverviewReads } from "./administration-overview-reads";
import { makeAdministrationReadCore } from "./administration-read-core";
import { makeAdministrationReservationReads } from "./administration-reservation-reads";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import { PaymentAdministrationService } from "./payment-administration.service";
import { withPreviewLocalPaymentAdministration } from "./payment-administration-provider";
import {
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "./posthog-reservation-history";

const makeReads = Effect.gen(function* () {
  const readCore = yield* makeAdministrationReadCore;
  return {
    ...(yield* makeAdministrationReservationReads(readCore)),
    ...(yield* makeAdministrationBookingReads(readCore)),
    ...(yield* makeAdministrationOverviewReads),
  };
});

/** The PostHog history settings, read when the layer is built. */
const postHogHistoryRuntimeConfigLayer = Layer.effect(
  PostHogHistoryRuntimeConfig,
  Effect.gen(function* () {
    const { environment, serviceName } = yield* postHogRuntimeConfig;
    const connection = yield* postHogManagementConnection;
    return {
      environment,
      serviceName,
      ...(connection._tag === "Some" && {
        apiKey: connection.value.apiKey,
        host: connection.value.host.toString(),
        projectId: connection.value.projectId,
      }),
    };
  })
);

/**
 * What administration reads about reservations and bookings: the Overview,
 * the reservation and booking lists, one of each, and the reservation export,
 * over Postgres, Dotypos and PostHog history.
 */
export class AdministrationReservationReads extends Context.Service<
  AdministrationReservationReads,
  Effect.Success<typeof makeReads>
>()("@deskohub-workspace/administration/AdministrationReservationReads") {
  static Default = Layer.effect(this, makeReads).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provideMerge(AdministrationCustomerDirectory.Default)
  );

  /** The reads over the caller's database and the deployment's integrations. */
  static overDatabase = <E, R>(
    payments: Layer.Layer<PaymentAdministrationService, E, R>
  ) =>
    this.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          WorkspaceDotyposLayer,
          PostHogReservationHistory.Default.pipe(
            Layer.provide(postHogHistoryRuntimeConfigLayer),
            Layer.provide(FetchHttpClient.layer)
          ),
          withPreviewLocalPaymentAdministration(payments),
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
      )
    );

  static LiveOverDatabase = this.overDatabase(
    PaymentAdministrationService.Default.pipe(Layer.provide(WorkspaceNexiLayer))
  );

  /** Cloud Run previews use mock payments and have no Nexi configuration. */
  static StandaloneOverDatabase = this.overDatabase(
    PaymentAdministrationService.fromNexi(
      NexiService.pipe(
        Effect.provide(WorkspaceNexiLayer),
        Effect.catchDefect(() =>
          Effect.fail(
            new NetworkError({ message: "Nexi configuration unavailable" })
          )
        )
      )
    )
  );

  /** The reads over the deployment's live integrations; reads its settings when built. */
  static Live = this.LiveOverDatabase.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );
}
