import {
  accountHandoffs,
  bindActions,
  bookingHandoffs,
  passHandoffs,
  publicHandoffs,
  type SubscriptionAdapter,
  savedCardHandoff,
  subscriptionHandoffs,
} from "@deskohub/workspace-ports";
import { Console, Effect, String as Strings } from "effect";
import { Command } from "effect/cli";
import { runCommand } from "./command-runtime";
import { DhwConfig } from "./config/dhw-config.service";
import { discoveryCommands } from "./discovery.command";
import { readEntryPackTerms } from "./entry-pack-terms";

/**
 * Keep the staff session and its headers out of the customer's browser.
 * `readDetails` adds what the selected Workspace says at that moment to the
 * printed instruction; the help, which can't be updated, stays without it.
 */
const handoffCommand = (
  name: string,
  {
    path,
    instruction,
  }: { readonly path: string; readonly instruction: string },
  readDetails?: typeof readEntryPackTerms
) =>
  Command.make(name, {}, () =>
    runCommand((json) =>
      Effect.gen(function* () {
        const { baseUrl } = yield* DhwConfig;
        const url = new URL(path, baseUrl).href;
        const fullInstruction = readDetails
          ? `${instruction} ${yield* readDetails}`
          : instruction;
        yield* Console.log(
          json
            ? JSON.stringify({
                status: "customer_action_required",
                url,
                instruction: fullInstruction,
              })
            : `${fullInstruction}\n${url}`
        );
      })
    )
  ).pipe(Command.withDescription(instruction));

const billing = handoffCommand("billing", savedCardHandoff);

const reservationCheckout = (
  space: "cowork" | "meeting-room" | "office" | "table"
) =>
  handoffCommand(space, {
    path: `/reservation/${space}`,
    instruction:
      "Sign in, choose the reservation and review the total and terms. Select a saved card if offered and complete payment. Check customer checkout status before repeating an uncertain payment.",
  });

const checkout = {
  cowork: reservationCheckout("cowork"),
  "meeting-room": reservationCheckout("meeting-room"),
  office: reservationCheckout("office"),
  table: reservationCheckout("table"),
  status: handoffCommand("status", {
    path: "/account/reservations",
    instruction:
      "Sign in and open the reservation to check payment status. Continue payment only if offered.",
  }),
};

const subscriptions = {
  start: handoffCommand("start", subscriptionHandoffs.start),
  status: handoffCommand("status", subscriptionHandoffs.status),
  cancelRenewal: handoffCommand(
    "cancel-renewal",
    subscriptionHandoffs.cancelRenewal
  ),
  changeCard: handoffCommand("change-card", subscriptionHandoffs.changeCard),
} satisfies SubscriptionAdapter<ReturnType<typeof handoffCommand>>;

const customerActions = bindActions(
  {
    ...publicHandoffs,
    ...accountHandoffs,
    ...bookingHandoffs,
    ...passHandoffs,
  },
  (_, operation, action) =>
    handoffCommand(
      Strings.kebabCase(operation),
      action,
      action === passHandoffs.passes.buyPack ? readEntryPackTerms : undefined
    )
);

/** Both the executable command and the typechecked port come from this same tree. */
function registerCustomer<
  const Groups extends Record<
    string,
    Record<string, ReturnType<typeof handoffCommand>>
  >,
>(
  groups: Groups & {
    checkout: Record<
      Parameters<typeof reservationCheckout>[0] | "status",
      ReturnType<typeof handoffCommand>
    >;
  }
) {
  const commands = Object.entries(groups).map(([capability, operations]) =>
    (capability === "billing"
      ? billing
      : Command.make(Strings.kebabCase(capability)).pipe(
          Command.withDescription(
            capability === "checkout"
              ? "Pay for a reservation or check the result on the signed-in website"
              : `Continue ${Strings.kebabCase(capability)} actions on the Workspace website`
          )
        )
    ).pipe(Command.withSubcommands(Object.values(operations)))
  );
  const registered = {
    discovery: {
      bindings: discoveryCommands,
      commands: Object.values(discoveryCommands),
    },
    groups: { bindings: groups, commands },
  };
  type Subcommand =
    (typeof registered)[keyof typeof registered]["commands"][number];
  return {
    registered,
    commands: [
      Command.make("customer").pipe(
        Command.withDescription(
          "Browse Workspace, start checkout, open Billing and manage subscriptions without staff credentials"
        ),
        Command.withSubcommands(
          Object.values(registered).flatMap<Subcommand>(
            (group) => group.commands
          )
        )
      ),
    ],
  };
}
export const customerAdapter = registerCustomer({
  ...customerActions,
  checkout,
  subscriptions,
});
