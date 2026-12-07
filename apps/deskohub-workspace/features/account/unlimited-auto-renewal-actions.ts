"use server";

import { Effect, Schema } from "effect";
import { accountActionError } from "@/features/account/account-action-guards";
import { m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { unlimitedAutoRenewalCancellationWithTransport } from "@/features/passes/backend/passes-transport.server";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";

const cancelAccountUnlimitedAutoRenewalAction = defineWorkspaceAction(
  {
    operation: "account.cancel-unlimited-auto-renewal",
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({ orderId: orderIdSchema }),
      {
        parseOptions: { onExcessProperty: "error" },
      }
    ),
    fallback: m.accountUnlimitedAutoRenewalError,
    logInput: false,
  },
  ({ orderId }, { locale }) =>
    unlimitedAutoRenewalCancellationWithTransport({ locale, orderId }).pipe(
      Effect.map((status) => ({ status })),
      Effect.catchTag("CustomerAccountAccessError", (error) =>
        Effect.fail(accountActionError(locale)(error))
      )
    )
);

export const cancelAccountUnlimitedAutoRenewal: typeof cancelAccountUnlimitedAutoRenewalAction =
  async (
    ...args: Parameters<typeof cancelAccountUnlimitedAutoRenewalAction>
  ) => {
    "use server";
    return await cancelAccountUnlimitedAutoRenewalAction(...args);
  };
