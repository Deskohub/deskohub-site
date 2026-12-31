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
import { internalWorkspaceEmailRecipientFor } from "@deskohub/workspace-backend/shared/backend/email/workspace-email-recipients";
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

export interface SimulatedWorkerInvoiceEmail {
  readonly audience: "customer" | "internal";
  readonly ownReservation: boolean;
  readonly foreign: boolean;
  readonly idempotencyKey: string | undefined;
  readonly pdfAttachments: readonly {
    readonly filename: string;
    readonly contentType: string | undefined;
    readonly bytes: Uint8Array;
  }[];
}

// Import only after the installed test has routed the application to its
// local databases. Each worker builds its layers under its own configuration.
export const bookingWorkers = (links: {
  readonly origin: string;
  readonly sibling: string;
  readonly orderId: string;
  readonly recipient: string;
}) => {
  const internalRecipient = internalWorkspaceEmailRecipientFor(
    links.recipient
  ).email;
  const messages: Array<{ ownReservation: boolean; foreign: boolean }> = [];
  const invoiceEmails: SimulatedWorkerInvoiceEmail[] = [];
  let nonInvoicePdfAttachments = 0;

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
          const toEmail = Array.isArray(message.to)
            ? undefined
            : message.to.email;
          const forCustomer = toEmail === links.recipient;
          const forInternal = toEmail === internalRecipient;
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
          const ownReservation = forCustomer && local(access) && local(invoice);
          const foreign = destinations.some(
            (link) => link.origin === links.sibling
          );
          const pdfAttachments = (message.attachments ?? [])
            .filter(
              (attachment) =>
                attachment.contentType === "application/pdf" ||
                attachment.filename.toLowerCase().endsWith(".pdf")
            )
            .map((attachment) => ({
              filename: attachment.filename,
              contentType: attachment.contentType,
              bytes: new Uint8Array(
                Buffer.isBuffer(attachment.content)
                  ? attachment.content
                  : Buffer.from(attachment.content)
              ),
            }));
          const tags = message.tags ?? [];
          const isInvoiceEmail =
            (tags.includes("workspace-invoice-customer") && forCustomer) ||
            (tags.includes("workspace-invoice-internal") && forInternal);
          if (isInvoiceEmail) {
            invoiceEmails.push({
              audience: forCustomer ? "customer" : "internal",
              ownReservation,
              foreign,
              idempotencyKey: message.idempotencyKey,
              pdfAttachments,
            });
          } else {
            nonInvoicePdfAttachments += pdfAttachments.length;
          }
          messages.push({
            ownReservation,
            foreign,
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
  return {
    processor,
    messages,
    invoiceEmails,
    getNonInvoicePdfAttachments: () => nonInvoicePdfAttachments,
    reservationHoldCleanup,
    completed,
  };
};
