/** A capability is adopted as a unit. Keep the concrete signatures with satisfies. */
export type CapabilityAdapter<Operations extends string, Handler> = {
  readonly [Operation in Operations]: Handler;
};

/** Only a customer in the signed-in UI can view or change a stored card. */
export const savedCardHandoff = {
  path: "/account/billing",
  instruction:
    "Sign in and open Payment methods in Billing if available. Add or remove cards there and check the result after returning from Nexi.",
} as const;

export const subscriptionOperations = [
  "start",
  "status",
  "cancelRenewal",
  "changeCard",
] as const;
export type SubscriptionOperation = (typeof subscriptionOperations)[number];
export type SubscriptionAdapter<Handler> = CapabilityAdapter<
  SubscriptionOperation,
  Handler
>;

/** The browser owns sign-in, terms, final confirmation and payment-provider authentication.
 * A handoff is never evidence that a customer consented or that an operation succeeded.
 */
export const subscriptionHandoffs = {
  start: {
    path: "/passes/unlimited",
    instruction:
      "Select automatic renewal if offered, then review the amount and terms before confirming.",
  },
  status: {
    path: "/account/passes",
    instruction:
      "Sign in and check the renewal status on the Unlimited membership.",
  },
  cancelRenewal: {
    path: "/account/passes",
    instruction:
      "Sign in, choose the membership and confirm stopping renewal. Check the resulting status. On the renewal day, a charge that already started may still buy one more period, or is refunded in full.",
  },
  changeCard: {
    path: "/account/passes",
    instruction:
      "Sign in, choose Change card on an eligible membership and complete verification. Check the result after returning.",
  },
} as const satisfies SubscriptionAdapter<{
  readonly path: `/${string}`;
  readonly instruction: string;
}>;

export type DiscoveryOperation = "offerings" | "availability" | "quote";
export type DiscoveryAdapter<Handler> = CapabilityAdapter<
  DiscoveryOperation,
  Handler
>;

export const discoveryTools = {
  offerings: "list_offerings",
  availability: "check_availability",
  quote: "get_quote",
} as const satisfies DiscoveryAdapter<string>;

export {
  type AccountCapability,
  type AccountOperation,
  accountHandoffs,
} from "./account";
export type {
  AdministrationPort,
  CustomerPort,
  InteractiveHandler,
  PublicPort,
  SurfaceBindings,
  WorkspaceAdapter,
} from "./audiences";
export {
  type BookingOperation,
  type BookingPort,
  bookingHandoffs,
} from "./booking";
export {
  type BrowserAction,
  type BrowserActions,
  bindActions,
  passHandoffs,
  publicHandoffs,
} from "./handoffs";
export {
  type StaffAdapter,
  type StaffOperation,
  type StaffPort,
  staffApiReference,
  staffBackfillCommands,
  staffHandoffs,
} from "./staff";
