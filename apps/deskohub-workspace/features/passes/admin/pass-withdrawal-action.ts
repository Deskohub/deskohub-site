"use server";

import { CliServiceUnavailable } from "@deskohub/workspace-admin-api";
import { PassWithdrawalNotFoundError } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals";
import { AdminPassesUnavailable } from "@deskohub/workspace-rpc";
import { Layer, Schema } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { orderIdSchema } from "@/features/order";
import { retryAdministrationPassWithdrawal as retryWhereTransportPlaces } from "./pass-withdrawals-transport.server";

const action = defineAdministrationAction(
  {
    operation: "administration.retry-pass-withdrawal",
    schema: Schema.toStandardSchemaV1(Schema.Struct({ passId: orderIdSchema })),
    failureCopy: {
      timeout: m.administrationActionTimedOut,
      unexpected: m.administrationActionFailedUnexpectedly,
    },
    capabilities: Layer.empty,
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
