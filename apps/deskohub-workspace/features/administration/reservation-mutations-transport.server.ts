import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  ReservationWithdrawalNotFoundError,
  retryReservationWithdrawal,
} from "@deskohub/workspace-backend/features/administration/reservation-withdrawal-settlement";
import { invoiceIdSchema } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Effect, Layer } from "effect";
import { currentAdministrationProvenance } from "@/features/administration/administration-provenance";
import {
  WithdrawalService,
  WithdrawalUnavailableError,
} from "@/features/withdrawal/backend/withdrawal.service";
import { updateInvalidatedTags } from "@/shared/backend/cache-invalidation";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import type {
  ReservationCancellationInput,
  ReservationRestorationInput,
  ReservationWithdrawalSettlementInput,
} from "./contracts";
import {
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
} from "./reservation-access-administration.service";
import {
  ReservationAdministrationError,
  ReservationAdministrationService,
} from "./reservation-administration.service";

/** Local administration publishes its queue messages as every Admin action does. */
const administrationOverVercelQueues =
  ReservationAdministrationService.Live.pipe(
    Layer.provide(VercelQueuePublisher)
  );

type ReservationAccessMutationInput = Parameters<
  ReservationAccessAdministration["Service"]["mutate"]
>[0];

const remoteRefusal = (refusal: {
  readonly code: ReservationAdministrationError["code"];
  readonly reason: ReservationAdministrationError["reason"];
  readonly refundedPayment?: ReservationAdministrationError["refundedPayment"];
}) =>
  Effect.fail(
    new ReservationAdministrationError({
      code: refusal.code,
      reason: refusal.reason,
      ...(refusal.refundedPayment !== undefined && {
        refundedPayment: refusal.refundedPayment,
      }),
      message: "The workspace backend refused the reservation change.",
    })
  );

/** Remote cancellation for one reservation, mapping backend refusals to the local error. */
export const cancelAdministrationReservationRemote =
  (input: ReservationCancellationInput) => (client: WorkspaceRpcClient) =>
    client.cancelAdministrationReservation(input).pipe(
      Effect.flatMap(updateInvalidatedTags),
      Effect.map((result) => ({
        ...result,
        invoice:
          result.invoice === null
            ? null
            : {
                ...result.invoice,
                invoiceId: invoiceIdSchema.make(result.invoice.invoiceId),
              },
      })),
      Effect.catchTag("AdminReservationMutationRefused", remoteRefusal)
    );

/**
 * Cancels a reservation where the transport places it. A remote refusal
 * comes back as the local error, so the action's copy reads both alike.
 */
export const cancelAdministrationReservation = (
  locale: SupportedLocale,
  input: ReservationCancellationInput
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const administration = yield* ReservationAdministrationService;
      return yield* administration.cancel({
        ...input,
        actor: { source, administrator: actor },
      });
    }).pipe(Effect.provide(administrationOverVercelQueues)),
    cancelAdministrationReservationRemote(input)
  );

/** Remote restoration for one cancelled reservation, mapping backend refusals to the local error. */
export const restoreAdministrationReservationRemote =
  (input: ReservationRestorationInput) => (client: WorkspaceRpcClient) =>
    client.restoreAdministrationReservation(input).pipe(
      Effect.flatMap(updateInvalidatedTags),
      Effect.map((result) => ({
        ...result,
        invoice:
          result.invoice === null
            ? null
            : {
                ...result.invoice,
                invoiceId:
                  result.invoice.invoiceId === null
                    ? null
                    : invoiceIdSchema.make(result.invoice.invoiceId),
              },
      })),
      Effect.catchTag("AdminReservationMutationRefused", remoteRefusal)
    );

/** Restores a cancelled reservation where the transport places it. */
export const restoreAdministrationReservation = (
  locale: SupportedLocale,
  input: ReservationRestorationInput
) =>
  withAdministrationTransport(
    locale,
    Effect.gen(function* () {
      const { actor, source } = yield* currentAdministrationProvenance;
      const administration = yield* ReservationAdministrationService;
      return yield* administration.restore({
        ...input,
        actor: { source, administrator: actor },
      });
    }).pipe(Effect.provide(administrationOverVercelQueues)),
    restoreAdministrationReservationRemote(input)
  );

/** Remote withdrawal settlement for one reservation, mapping backend errors to the local ones. */
export const settleAdministrationReservationWithdrawalRemote =
  ({ reservationId }: ReservationWithdrawalSettlementInput) =>
  (client: WorkspaceRpcClient) =>
    client.settleAdministrationReservationWithdrawal({ reservationId }).pipe(
      Effect.flatMap(updateInvalidatedTags),
      Effect.catchTags({
        AdminReservationWithdrawalNotFound: () =>
          Effect.fail(new ReservationWithdrawalNotFoundError()),
        AdminReservationsUnavailable: () =>
          Effect.fail(
            new WithdrawalUnavailableError({
              message: "The workspace backend couldn't settle the withdrawal.",
            })
          ),
      })
    );

/**
 * Settles the reservation's customer withdrawal now where the transport
 * places it.
 */
export const settleAdministrationReservationWithdrawal = (
  locale: SupportedLocale,
  input: ReservationWithdrawalSettlementInput
) =>
  withAdministrationTransport(
    locale,
    retryReservationWithdrawal(input.reservationId).pipe(
      Effect.provide(WithdrawalService.Live)
    ),
    settleAdministrationReservationWithdrawalRemote(input)
  );

/** Remote door-access recovery for one reservation, mapping backend refusals to the local error. */
export const mutateAdministrationReservationAccessRemote =
  (input: ReservationAccessMutationInput) => (client: WorkspaceRpcClient) => {
    const { reservationId, ...mutation } = input;
    return client
      .mutateAdministrationReservationAccess({ reservationId, mutation })
      .pipe(
        Effect.flatMap(updateInvalidatedTags),
        Effect.catchTag("AdminReservationAccessRefused", ({ reason }) =>
          Effect.fail(
            new ReservationAccessAdministrationError({
              reason,
              message: "The workspace backend refused the access recovery.",
            })
          )
        )
      );
  };

/** Recovers a reservation's door access where the transport places it. */
export const mutateAdministrationReservationAccess = (
  locale: SupportedLocale,
  input: ReservationAccessMutationInput
) =>
  withAdministrationTransport(
    locale,
    Effect.flatMap(ReservationAccessAdministration, (administration) =>
      administration.mutate(input)
    ).pipe(
      Effect.map((grant) => ({ grantState: grant.state })),
      Effect.provide(ReservationAccessAdministration.Live)
    ),
    mutateAdministrationReservationAccessRemote(input)
  );
