"use server";

import type {
  UnlimitedAutoRenewalFailure,
  UnlimitedAutoRenewalStopReason,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewals";
import { Effect, Schema } from "effect";
import { accountActionError } from "@/features/account/account-action-guards";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import {
  accountUnlimitedPassHoldingsWithTransport,
  unlimitedAutoRenewalCancellationWithTransport,
} from "@/features/passes/backend/passes-transport.server";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";

const renewalInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ orderId: orderIdSchema }),
  { parseOptions: { onExcessProperty: "error" } }
);

const cancelAccountUnlimitedAutoRenewalAction = defineWorkspaceAction(
  {
    operation: "account.cancel-unlimited-auto-renewal",
    schema: renewalInputSchema,
    fallback: m.accountUnavailableDescription,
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

/** A pass's automatic renewal as the account holds it now. */
type UnlimitedAutoRenewalRead =
  | { readonly status: "pending" | "unavailable" }
  | {
      readonly status: "cancelled";
      readonly reason?: UnlimitedAutoRenewalStopReason;
      readonly failure?: UnlimitedAutoRenewalFailure;
    };

/**
 * Reads whether the pass still renews, for a control whose cancellation got
 * an unclear answer. A pass or renewal that isn't listed is `unavailable`:
 * its absence doesn't say that renewal was stopped. The holdings read lists
 * nothing without an active session, so that is refused first, with the
 * reason the customer can act on.
 */
const readAccountUnlimitedAutoRenewalAction = defineWorkspaceAction(
  {
    operation: "account.read-unlimited-auto-renewal",
    schema: renewalInputSchema,
    fallback: m.accountUnavailableDescription,
    logInput: false,
  },
  ({ orderId }, { locale }) =>
    Effect.flatMap(
      CurrentCustomerAccount,
      ({ requireActive }) => requireActive
    ).pipe(
      Effect.mapError(accountActionError(locale)),
      Effect.andThen(accountUnlimitedPassHoldingsWithTransport(locale)),
      Effect.map((passes): UnlimitedAutoRenewalRead => {
        const renewal =
          passes === "unavailable"
            ? undefined
            : passes.find((pass) => pass.orderId === orderId)?.autoRenewal;
        if (renewal?.status !== "cancelled") {
          return { status: renewal?.status ?? "unavailable" };
        }
        return {
          status: "cancelled",
          ...(renewal.reason && { reason: renewal.reason }),
          ...(renewal.failure && { failure: renewal.failure }),
        };
      }),
      Effect.provide(CurrentCustomerAccount.Live)
    )
);

export const readAccountUnlimitedAutoRenewal: typeof readAccountUnlimitedAutoRenewalAction =
  async (...args: Parameters<typeof readAccountUnlimitedAutoRenewalAction>) => {
    "use server";
    return await readAccountUnlimitedAutoRenewalAction(...args);
  };

export const cancelAccountUnlimitedAutoRenewal: typeof cancelAccountUnlimitedAutoRenewalAction =
  async (
    ...args: Parameters<typeof cancelAccountUnlimitedAutoRenewalAction>
  ) => {
    "use server";
    return await cancelAccountUnlimitedAutoRenewalAction(...args);
  };
