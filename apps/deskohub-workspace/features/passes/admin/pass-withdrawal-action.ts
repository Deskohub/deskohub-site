"use server";

import { CliServiceUnavailable } from "@deskohub/workspace-admin-api";
import { AdminPassesUnavailable } from "@deskohub/workspace-rpc";
import { Layer, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { orderIdSchema } from "@/features/order";
import {
  PassWithdrawalNotFoundError,
  retryAdministrationPassWithdrawalFromBackend,
  retryAdministrationPassWithdrawal as retryWhereTransportPlaces,
} from "./pass-withdrawals-transport.server";

const action = defineAdministrationAction(
  {
    operation: "administration.retry-pass-withdrawal",
    change: (input) =>
      administrationRpcChange("AdminPasses.retryWithdrawal", input),
    schema: Schema.toStandardSchemaV1(Schema.Struct({ passId: orderIdSchema })),
    failureCopy: {
      timeout: m.administrationActionTimedOut,
      unexpected: m.administrationActionFailedUnexpectedly,
    },
    capabilities: Layer.empty,
    installed: ({ passId }, _context, client) =>
      retryAdministrationPassWithdrawalFromBackend(client, passId),
    publicFailure: (cause, locale) => {
      if (cause instanceof PassWithdrawalNotFoundError)
        return m.passesWithdrawalNotFound({}, { locale });
      if (
        cause instanceof AdminPassesUnavailable ||
        cause instanceof CliServiceUnavailable
      )
        return m.administrationWithdrawalRetryUnavailable({}, { locale });
      return undefined;
    },
    revalidates: ({ passId }) => [
      administrationHref("/[locale]/admin"),
      administrationHref("/[locale]/admin/passes"),
      administrationHref("/[locale]/admin/passes/[passId]", { passId }),
    ],
  },
  ({ passId }, { locale }) => retryWhereTransportPlaces(locale, passId)
);

/** Settles the pass's customer withdrawal now, once staff fixed what held it up. */
export const retryAdministrationPassWithdrawal: typeof action = async (
  ...args
) => {
  return await action(...args);
};
