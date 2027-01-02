"use server";

import { AdministrationWorkspaceReservationId } from "@deskohub/workspace-admin-api";
import { ReservationWithdrawalNotFoundError } from "@deskohub/workspace-backend/features/administration/reservation-withdrawal-settlement";
import { Effect, Layer, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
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
import {
  searchAdministrationCustomersRemote,
  searchAdministrationCustomers as searchCustomersWhereTransportPlaces,
} from "./customer-transport.server";
import { m } from "./i18n";
import { ReservationAccessAdministrationError } from "./reservation-access-administration.service";
import { ReservationAdministrationError } from "./reservation-administration.service";
import {
  getReservationAccessErrorMessage,
  getReservationCancellationErrorMessage,
  getReservationRestorationErrorMessage,
} from "./reservation-error-messages";
import {
  cancelAdministrationReservationRemote,
  cancelAdministrationReservation as cancelReservationWhereTransportPlaces,
  mutateAdministrationReservationAccess as mutateAccessWhereTransportPlaces,
  mutateAdministrationReservationAccessRemote,
  restoreAdministrationReservationRemote,
  restoreAdministrationReservation as restoreReservationWhereTransportPlaces,
  settleAdministrationReservationWithdrawalRemote,
  settleAdministrationReservationWithdrawal as settleWithdrawalWhereTransportPlaces,
} from "./reservation-mutations-transport.server";
import {
  findAdministrationReservationId,
  findAdministrationReservationIdRemote,
} from "./reservation-reads-transport.server";

const failureCopy: WorkspaceActionFailureCopy = {
  timeout: m.administrationActionTimedOut,
  unexpected: m.administrationActionFailedUnexpectedly,
};

const getAdministrationReservationAction = defineAdministrationAction(
  {
    operation: "administration.get-reservation",
    change: (input) =>
      administrationRpcChange("AdminReservations.findReservationId", input),
    failureCopy,
    schema: reservationLookupStandardSchema,
    logInput: false,
    capabilities: Layer.empty,
    installed: ({ identifier }, _context, client) =>
      Effect.map(
        findAdministrationReservationIdRemote(identifier)(client),
        (reservationId) => ({ reservationId })
      ),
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
    change: (input) =>
      administrationRpcChange("AdminCustomers.searchCustomers", input),
    failureCopy,
    schema: customerSearchQuerySchema,
    logInput: false,
    capabilities: Layer.empty,
    installed: ({ query }, _context, client) =>
      searchAdministrationCustomersRemote(query)(client),
    fallback: m.administrationCustomerSearchUnavailable,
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
    change: (input) =>
      administrationRpcChange("AdminReservations.cancelReservation", input),
    failureCopy,
    schema: reservationCancellationStandardSchema,
    capabilities: Layer.empty,
    installed: (input, _context, client) =>
      cancelAdministrationReservationRemote(input)(client),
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
      change: (input) =>
        administrationRpcChange("AdminReservations.settleWithdrawal", input),
      failureCopy,
      schema: reservationWithdrawalSettlementStandardSchema,
      capabilities: Layer.empty,
      installed: (input, _context, client) =>
        settleAdministrationReservationWithdrawalRemote(input)(client),
      publicFailure: (cause, locale) => {
        if (cause instanceof ReservationWithdrawalNotFoundError) {
          return m.administrationWithdrawalRetryNotFound({}, { locale });
        }
        if (cause instanceof WithdrawalUnavailableError) {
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
    change: (input) =>
      administrationRpcChange("AdminReservations.restoreReservation", input),
    failureCopy,
    schema: reservationRestorationStandardSchema,
    capabilities: Layer.empty,
    installed: (input, _context, client) =>
      restoreAdministrationReservationRemote(input)(client),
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
    change: ({ reservationId, ...mutation }) =>
      administrationRpcChange("AdminReservations.mutateAccess", {
        reservationId,
        mutation,
      }),
    failureCopy,
    schema: reservationAccessMutationSchema,
    capabilities: Layer.empty,
    installed: (input, _context, client) =>
      mutateAdministrationReservationAccessRemote(input)(client),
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
