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
import { ReservationInvoiceService } from "../accounting/backend/reservation-invoice.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { makeAdministrationReadCore } from "./administration-read-core";
import { makeAdministrationReservationReads } from "./administration-reservation-reads";
import { AdministrationCustomerDirectory } from "./customer-directory.service";
import { PaymentAdministrationService } from "./payment-administration.service";
import {
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "./posthog-reservation-history";

type IAdministrationReservationReads = Effect.Success<
  ReturnType<typeof makeAdministrationReservationReads>
>;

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
 * What administration reads about reservations: the list, export, detail
 * and lookup, over Postgres, Dotypos, PostHog and the payment providers.
 */
export class AdministrationReservationReads extends Context.Service<
  AdministrationReservationReads,
  IAdministrationReservationReads
>()("@deskohub-workspace/administration/AdministrationReservationReads") {
  static Default = Layer.effect(
    this,
    Effect.flatMap(
      makeAdministrationReadCore,
      makeAdministrationReservationReads
    )
  ).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provideMerge(AdministrationCustomerDirectory.Default)
  );

  /** The reads over the caller's database and the deployment's integrations. */
  static LiveOverDatabase = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDotyposLayer,
        PostHogReservationHistory.Default.pipe(
          Layer.provide(postHogHistoryRuntimeConfigLayer),
          Layer.provide(FetchHttpClient.layer)
        ),
        PaymentAdministrationService.Default.pipe(
          Layer.provide(WorkspaceNexiLayer)
        ),
        ReservationAuthorDirectory.Default,
        WorkspaceReservationRepository.Default,
        ReservationInvoiceService.LiveOverDatabase
      )
    )
  );

  /** The reads over the deployment's live integrations; reads its settings when built. */
  static Live = this.LiveOverDatabase.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );
}
