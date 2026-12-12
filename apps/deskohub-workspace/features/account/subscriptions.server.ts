import "server-only";
import type { SubscriptionAdapter } from "@deskohub/workspace-ports";
import { beginUnlimitedCheckout } from "@/features/passes/unlimited-checkout-actions";
import { loadCustomerAccountUnlimitedPasses } from "./account-unlimited-passes.server";
import { subscriptionActions } from "./subscription-actions";

/** The same actions used by the browser controls, plus server-only account and checkout bindings. */
export const subscriptions = {
  ...subscriptionActions,
  start: beginUnlimitedCheckout,
  status: loadCustomerAccountUnlimitedPasses,
} satisfies SubscriptionAdapter<(...args: never[]) => Promise<unknown>>;
