import type { CustomerPassId } from "@deskohub/workspace-customer-api";
import type { SubscriptionAdapter } from "@deskohub/workspace-ports";

type PassId = typeof CustomerPassId.Type;
export type UnlimitedSubscriptionHandler =
  | (() => void)
  | ((passId: PassId) => void);

/** The app's operation-specific signatures for the complete subscription port. */
export interface UnlimitedSubscriptionBindings {
  readonly start: () => void;
  readonly status: () => void;
  readonly cancelRenewal: (passId: PassId) => void;
  readonly changeCard: (passId: PassId) => void;
}

/** Compile-time check that every shared subscription operation is present. */
export type CompleteUnlimitedSubscriptionBindings =
  UnlimitedSubscriptionBindings &
    SubscriptionAdapter<UnlimitedSubscriptionHandler>;
