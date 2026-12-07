"use server";

import {
  AdministrationWorkspaceReservationId,
  CliServiceUnavailable,
} from "@deskohub/workspace-admin-api";
import { ReservationWithdrawalNotFoundError } from "@deskohub/workspace-backend/features/administration/reservation-withdrawal-settlement";
import { Effect, Layer, Schema } from "effect";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { WithdrawalUnavailableError } from "@/features/withdrawal/backend/withdrawal.service";
import type { WorkspaceActionFailureCopy } from "@/shared/backend/workspace-action";
import { administrationHref } from "./administration-href";
import {
  type ReservationCancellationInput,
  type ReservationRestorationInput,
  type ReservationWithdrawalSettlementInput,
  reservationCancellationStandardSchema,
  reservationLookupStandardSchema,
  reservationRestorationStandardSchema,
  reservationWithdrawalSettlementStandardSchema,
} from "./contracts";
import { customerSearchQuerySchema } from "./customer-search-query";
import { searchAdministrationCustomers as searchCustomersWhereTransportPlaces } from "./customer-transport.server";
import { m } from "./i18n";
import { ReservationAccessAdministrationError } from "./reservation-access-administration.service";
import { ReservationAdministrationError } from "./reservation-administration.service";
import {
  getReservationAccessErrorMessage,
  getReservationCancellationErrorMessage,
  getReservationRestorationErrorMessage,
} from "./reservation-error-messages";

import {
  cancelAdministrationReservation as cancelReservationWhereTransportPlaces,
  mutateAdministrationReservationAccess as mutateAccessWhereTransportPlaces,
  restoreAdministrationReservation as restoreReservationWhereTransportPlaces,
  settleAdministrationReservationWithdrawal as settleWithdrawalWhereTransportPlaces,
} from "./reservation-mutations-transport.server";
import { findAdministrationReservationId } from "./reservation-reads-transport.server";

const failureCopy: WorkspaceActionFailureCopy = {
  timeout: m.administrationActionTimedOut,
  unexpected: m.administrationActionFailedUnexpectedly,
};

const getAdministrationReservationAction = defineAdministrationAction(
  {
    operation: "administration.get-reservation",
    failureCopy,
    schema: reservationLookupStandardSchema,
    logInput: false,
    capabilities: Layer.empty,
    fallback: m.administrationReservationLookupUnavailable,
  },
  ({ identifier }, { locale }) =>
    Effect.map(
      findAdministrationReservationId(locale, identifier),
      (reservationId) => ({ reservationId })
    )
);

export const getAdministrationReservation: typeof getAdministrationReservationAction =
  async (...args: Parameters<typeof getAdministrationReservationAction>) => {
    "use server";
    return await getAdministrationReservationAction(...args);
  };

const searchAdministrationCustomersAction = defineAdministrationAction(
  {
    operation: "administration.search-customers",
    failureCopy,
    schema: customerSearchQuerySchema,
    logInput: false,
    capabilities: Layer.empty,
    publicFailure: (_, locale) =>
      m.administrationCustomerSearchUnavailable({}, { locale }),
  },
  ({ query }, { locale }) => searchCustomersWhereTransportPlaces(locale, query)
);

export const searchAdministrationCustomers: typeof searchAdministrationCustomersAction =
  async (...args: Parameters<typeof searchAdministrationCustomersAction>) => {
    "use server";
    return await searchAdministrationCustomersAction(...args);
  };

const reservationPath = ({ reservationId }: { reservationId: string }) => [
  administrationHref("/[locale]/admin/reservations/[reservationId]", {
    reservationId,
  }),
];

const cancelAdministrationReservationAction = defineAdministrationAction(
  {
    operation: "administration.cancel-reservation",
    failureCopy,
    schema: reservationCancellationStandardSchema,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      cause instanceof ReservationAdministrationError
        ? getReservationCancellationErrorMessage(cause.reason, locale)
        : m.administrationReservationCancellationFailed({}, { locale }),
    revalidates: reservationPath,
  },
  (input: ReservationCancellationInput, { locale }) =>
    cancelReservationWhereTransportPlaces(locale, input)
);

export const cancelAdministrationReservation: typeof cancelAdministrationReservationAction =
  async (...args: Parameters<typeof cancelAdministrationReservationAction>) => {
    "use server";
    return await cancelAdministrationReservationAction(...args);
  };

const settleAdministrationReservationWithdrawalAction =
  defineAdministrationAction(
    {
      operation: "administration.settle-reservation-withdrawal",
      failureCopy,
      schema: reservationWithdrawalSettlementStandardSchema,
      capabilities: Layer.empty,
      publicFailure: (cause, locale) => {
        if (cause instanceof ReservationWithdrawalNotFoundError) {
          return m.administrationWithdrawalRetryNotFound({}, { locale });
        }
        if (
          cause instanceof WithdrawalUnavailableError ||
          cause instanceof CliServiceUnavailable
        ) {
          return m.administrationWithdrawalRetryUnavailable({}, { locale });
        }
        return undefined;
      },
      revalidates: reservationPath,
    },
    (input: ReservationWithdrawalSettlementInput, { locale }) =>
      settleWithdrawalWhereTransportPlaces(locale, input)
  );

/**
 * Settles the reservation's customer withdrawal now, with every waiting step
 * due at once, as the scheduled settlement would.
 */
export const settleAdministrationReservationWithdrawal: typeof settleAdministrationReservationWithdrawalAction =
  async (
    ...args: Parameters<typeof settleAdministrationReservationWithdrawalAction>
  ) => {
    "use server";
    return await settleAdministrationReservationWithdrawalAction(...args);
  };

const restoreAdministrationReservationAction = defineAdministrationAction(
  {
    operation: "administration.restore-reservation",
    failureCopy,
    schema: reservationRestorationStandardSchema,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      cause instanceof ReservationAdministrationError
        ? getReservationRestorationErrorMessage(
            cause.reason,
            locale,
            cause.refundedPayment
          )
        : m.administrationReservationRestorationFailed({}, { locale }),
    revalidates: reservationPath,
  },
  (input: ReservationRestorationInput, { locale }) =>
    restoreReservationWhereTransportPlaces(locale, input)
);

export const restoreAdministrationReservation: typeof restoreAdministrationReservationAction =
  async (
    ...args: Parameters<typeof restoreAdministrationReservationAction>
  ) => {
    "use server";
    return await restoreAdministrationReservationAction(...args);
  };

const reservationAccessMutationSchema = Schema.toStandardSchemaV1(
  Schema.Union([
    Schema.Struct({
      reservationId: AdministrationWorkspaceReservationId,
      kind: Schema.Literals(["retry-failed", "reissue"]),
    }),
    Schema.Struct({
      reservationId: AdministrationWorkspaceReservationId,
      kind: Schema.Literal("confirm-provider-credential-removed"),
      providerCredentialRemoved: Schema.Literal(true),
    }),
  ])
);

const mutateReservationAccessAction = defineAdministrationAction(
  {
    operation: "administration.mutate-reservation-access",
    failureCopy,
    schema: reservationAccessMutationSchema,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      cause instanceof ReservationAccessAdministrationError
        ? getReservationAccessErrorMessage(cause.reason, locale)
        : m.administrationReservationAccessRecoveryFailed({}, { locale }),
    revalidates: reservationPath,
  },
  (input, { locale }) => mutateAccessWhereTransportPlaces(locale, input)
);

export const mutateReservationAccess: typeof mutateReservationAccessAction =
  async (...args: Parameters<typeof mutateReservationAccessAction>) => {
    "use server";
    return await mutateReservationAccessAction(...args);
  };
