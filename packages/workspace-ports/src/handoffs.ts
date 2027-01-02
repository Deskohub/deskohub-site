/** A browser destination never conveys the caller's authority or proves completion. */
export interface BrowserAction {
  readonly path: `/${string}`;
  readonly instruction: string;
  readonly scope:
    | "navigation"
    | "reservations:read"
    | "reservations:create"
    | "passes:manage";
}
export type BrowserActions = Readonly<
  Record<string, Readonly<Record<string, BrowserAction>>>
>;

export type Capabilities<Actions extends BrowserActions> = {
  readonly [Capability in keyof Actions]: keyof Actions[Capability] & string;
};

const passAction = (path: BrowserAction["path"], instruction: string) =>
  ({ path, instruction, scope: "passes:manage" }) as const;
const managePass = (instruction: string) =>
  passAction("/account/passes", instruction);

/** `entryPackTerms` is what a buyer must know before paying for a pack. */
export const passHandoffs = (entryPackTerms: string) =>
  ({
    passes: {
      offers: passAction(
        "/pricing",
        "Review the available entry packs and memberships."
      ),
      startDates: passAction(
        "/passes/unlimited",
        "Choose a tier and check eligible start dates."
      ),
      buyPack: passAction(
        "/passes/entry-pack",
        `Choose a pack and review the order. ${entryPackTerms}`
      ),
      buyUnlimited: passAction(
        "/passes/unlimited",
        "Choose a membership and review the order."
      ),
      gift: passAction(
        "/pricing",
        "Select an entry pack or Unlimited, then enter the recipient's details at checkout."
      ),
      claimGift: managePass(
        "Open the personal invitation from your email and sign in as the recipient. Check your passes here afterwards. Never share the invitation."
      ),
      resendGift: managePass(
        "Find the gift under purchases for others and resend its invitation if eligible."
      ),
      reviewPrice: passAction(
        "/pricing",
        "Continue your checkout to apply or remove a discount and review the updated price before paying."
      ),
      pay: managePass(
        "Use your private checkout link to review the terms and confirm payment. Check your passes here afterwards."
      ),
      status: managePass(
        "Open your private order link to check payment, retry or withdraw if eligible. Check issued passes here."
      ),
      holdings: managePass(
        "Sign in to inspect entries, dates, status and desk assignments."
      ),
      redeem: managePass(
        "Choose an eligible entry pack and book a coworking visit. Confirm the funding at checkout."
      ),
      funding: passAction(
        "/account",
        "Check the reservation for an entry pack payment label."
      ),
      access: managePass(
        "Open the current membership's access details privately. Never share access codes."
      ),
      extend: managePass(
        "Select an eligible membership and choose renewal to review the next period."
      ),
    },
  }) as const satisfies BrowserActions;

export const publicHandoffs = {
  resources: {
    privacy: {
      path: "/account/legal",
      instruction:
        "Review legal documents and manage analytics preferences on this device. The link does not grant consent.",
      scope: "navigation",
    },
    contact: {
      path: "/contact",
      instruction: "Open the contact form and send your message.",
      scope: "navigation",
    },
    gallery: {
      path: "/gallery",
      instruction: "Browse the Workspace photo gallery.",
      scope: "navigation",
    },
    faq: {
      path: "/faq",
      instruction:
        "Read the public FAQ and current occupancy information on the Workspace website.",
      scope: "navigation",
    },
    android: {
      path: "/android",
      instruction: "Review available Android releases and download the app.",
      scope: "navigation",
    },
  },
} as const satisfies BrowserActions;

export type ActionBindings<Actions extends BrowserActions, Handler> = {
  readonly [Capability in keyof Actions]: {
    readonly [Operation in keyof Actions[Capability]]: Handler;
  };
};

/** Retain each capability's own keys while constructing the executable registry. */
export function bindActions<const Actions extends BrowserActions, Handler>(
  actions: Actions,
  bind: (
    capability: string,
    operation: string,
    action: BrowserAction
  ) => Handler
): ActionBindings<Actions, Handler>;
export function bindActions<Handler>(
  actions: BrowserActions,
  bind: (
    capability: string,
    operation: string,
    action: BrowserAction
  ) => Handler
) {
  return Object.fromEntries(
    Object.entries(actions).map(([capability, operations]) => [
      capability,
      Object.fromEntries(
        Object.entries(operations).map(([operation, action]) => [
          operation,
          bind(capability, operation, action),
        ])
      ),
    ])
  );
}
