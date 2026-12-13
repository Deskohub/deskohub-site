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

/** Keep the staff session and its headers out of the customer's browser. */
const handoffCommand = (
  name: string,
  { path, instruction }: { readonly path: string; readonly instruction: string }
) =>
  Command.make(name, {}, () =>
    runCommand((json) =>
      Effect.gen(function* () {
        const { baseUrl } = yield* DhwConfig;
        const url = new URL(path, baseUrl).href;
        yield* Console.log(
          json
            ? JSON.stringify({
                status: "customer_action_required",
                url,
                instruction,
              })
            : `${instruction}\n${url}`
        );
      })
    )
  ).pipe(Command.withDescription(instruction));

const billing = handoffCommand("billing", savedCardHandoff);

const checkout = Command.make("checkout").pipe(
  Command.withDescription(
    "Pay for a reservation or check the result on the signed-in website"
  ),
  Command.withSubcommands([
    ...(["cowork", "meeting-room", "office", "table"] as const).map((space) =>
      handoffCommand(space, {
        path: `/reservation/${space}`,
        instruction:
          "Sign in, choose the reservation and review the total and terms. Select a saved card if offered and complete payment. Check customer checkout status before repeating an uncertain payment.",
      })
    ),
    handoffCommand("status", {
      path: "/account/reservations",
      instruction:
        "Sign in and open the reservation to check payment status. Continue payment only if offered.",
    }),
  ])
);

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
  (_, operation, action) => handoffCommand(Strings.kebabCase(operation), action)
);

/** Both the executable command and the typechecked port come from this same tree. */
function registerCustomer<
  const Groups extends Record<
    string,
    Record<string, ReturnType<typeof handoffCommand>>
  >,
>(groups: Groups) {
  const commands = Object.entries(groups).map(([capability, operations]) =>
    (capability === "billing"
      ? billing
      : Command.make(Strings.kebabCase(capability)).pipe(
          Command.withDescription(
            `Continue ${Strings.kebabCase(capability)} actions on the Workspace website`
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
    checkout: { commands: [checkout] },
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
  subscriptions,
});
