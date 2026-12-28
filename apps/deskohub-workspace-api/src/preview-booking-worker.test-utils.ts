import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  EmailServiceTag,
} from "@deskohub/email";
import { WorkspaceBackendLive } from "@deskohub/workspace-backend";
import {
  type ReservationHoldCleanupOutcome,
  ReservationHoldCleanupService,
} from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { SeatingMapReleaseGate } from "@deskohub/workspace-backend/features/reservation/backend/seating-map-release-gate";
import { ServerAnalytics } from "@deskohub/workspace-backend/shared/backend/analytics/server-analytics.service";
import { workspaceDefaultFromAddress } from "@deskohub/workspace-backend/shared/backend/config/email.config";
import { ContainerDotypos } from "@deskohub/workspace-backend/shared/container-dotypos";
import { FixtureIgloohome } from "@deskohub/workspace-backend/shared/container-igloohome";
import { consumePaidFulfillmentMessage } from "@deskohub/workspace-backend/workers/paid-fulfillment-triggers";
import { WorkerReservationFulfillmentOverServices } from "@deskohub/workspace-backend/workers/reservation-fulfillment-live";
import {
  reservationAccessPath,
  reservationInvoicePath,
} from "@deskohub/workspace-domain/features/reservation/routes";
import { Effect, Layer } from "effect";
import {
  type PreviewApplicationConsumerDependencies,
  PreviewWorkerHoldCleanup,
} from "./preview-application-consumers";

// Import only after the installed test has routed the application to its
// local databases. Each worker builds its layers under its own configuration.
export const bookingWorkers = (links: {
  readonly origin: string;
  readonly sibling: string;
  readonly orderId: string;
  readonly recipient: string;
}) => {
  const messages: Array<{ ownReservation: boolean; foreign: boolean }> = [];
  const mail = Layer.merge(
    Layer.succeed(EmailConfigTag, {
      defaultFrom: {
        email: workspaceDefaultFromAddress,
        name: "Deskohub Workspace",
      },
    }),
    Layer.succeed(EmailServiceTag, {
      send: (message) =>
        Effect.sync(() => {
          const body = message.html ?? "";
          const forCustomer =
            !Array.isArray(message.to) && message.to.email === links.recipient;
          const access = `${reservationAccessPath}/${links.orderId}`;
          const invoice = `${reservationInvoicePath}/${links.orderId}`;
          const destinations = Array.from(
            body.matchAll(/href="(https:\/\/[^"]+)"/g),
            ([, href]) => new URL(href ?? "")
          );
          const local = (suffix: string) =>
            destinations.some(
              (link) =>
                link.origin === links.origin && link.pathname.endsWith(suffix)
            );
          messages.push({
            ownReservation: forCustomer && local(access) && local(invoice),
            foreign: destinations.some((link) => link.origin === links.sibling),
          });
          return {
            id: EmailDeliveryIdSchema.make(`console-${crypto.randomUUID()}`),
            status: "sent",
            provider: "console",
            timestamp: new Date(),
          };
        }),
      sendBatch: () => Effect.die(new Error("Unexpected preview bulk email")),
    })
  );
  const host = Layer.fresh(
    Layer.mergeAll(
      WorkspaceBackendLive,
      ContainerDotypos,
      Layer.succeed(ServerAnalytics, { capture: () => Effect.void })
    )
  );
  const processor = consumePaidFulfillmentMessage(
    WorkerReservationFulfillmentOverServices.pipe(
      Layer.provide(
        Layer.mergeAll(
          host,
          SeatingMapReleaseGate.fromDecision(false),
          FixtureIgloohome,
          mail
        )
      )
    )
  );

  const completed: Array<{
    orderId: string;
    deadline: string;
    outcome: ReservationHoldCleanupOutcome;
  }> = [];
  const reservationHoldCleanup: PreviewApplicationConsumerDependencies["reservationHoldCleanup"] =
    Layer.effect(
      ReservationHoldCleanupService,
      Effect.map(ReservationHoldCleanupService, (cleanup) => ({
        ...cleanup,
        cancelOrderHold: (input) =>
          cleanup.cancelOrderHold(input).pipe(
            Effect.tap((outcome) =>
              Effect.sync(() => {
                completed.push({
                  orderId: input.orderId,
                  deadline: input.holdExpiresAt.toString(),
                  outcome,
                });
              })
            )
          ),
      }))
    ).pipe(Layer.provide(PreviewWorkerHoldCleanup), Layer.provide(host));
  return { processor, messages, reservationHoldCleanup, completed };
};
