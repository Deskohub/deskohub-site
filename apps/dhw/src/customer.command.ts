import {
  type SubscriptionAdapter,
  savedCardHandoff,
  subscriptionHandoffs,
} from "@deskohub/workspace-ports";
import { Console, Effect } from "effect";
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

export const billing = handoffCommand("billing", savedCardHandoff);

export const subscriptions = {
  start: handoffCommand("start", subscriptionHandoffs.start),
  status: handoffCommand("status", subscriptionHandoffs.status),
  cancelRenewal: handoffCommand(
    "cancel-renewal",
    subscriptionHandoffs.cancelRenewal
  ),
  changeCard: handoffCommand("change-card", subscriptionHandoffs.changeCard),
} satisfies SubscriptionAdapter<ReturnType<typeof handoffCommand>>;

export const customerCommand = Command.make("customer").pipe(
  Command.withDescription(
    "Browse Workspace, open Billing and manage subscriptions without staff credentials"
  ),
  Command.withSubcommands([
    ...Object.values(discoveryCommands),
    billing,
    Command.make("subscriptions").pipe(
      Command.withDescription(
        "Continue Unlimited renewal management on the website"
      ),
      Command.withSubcommands(Object.values(subscriptions))
    ),
  ])
);
