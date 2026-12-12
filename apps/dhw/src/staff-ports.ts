import {
  type BrowserAction,
  bindActions,
  staffApiReference,
  staffHandoffs,
} from "@deskohub/workspace-ports";
import { Console, Effect, String as Strings } from "effect";
import { Command } from "effect/cli";
import { runAuthenticatedCommand, runCommand } from "./command-runtime";
import { DhwConfig } from "./config/dhw-config.service";

type ExistingCommand =
  | Command.Command.Any
  | readonly [Command.Command.Any, ...Command.Command.Any[]];
type ExistingCommands = ReadonlyMap<string, ExistingCommand>;
const isCommandTuple = (
  command: ExistingCommand
): command is readonly [Command.Command.Any, ...Command.Command.Any[]] =>
  Array.isArray(command);

const createHandoffCommand = (operation: string, action: BrowserAction) =>
  Command.make(Strings.kebabCase(operation), {}, () => {
    const printHandoff = (json: boolean) =>
      Effect.gen(function* () {
        const { baseUrl } = yield* DhwConfig;
        const url = new URL(action.path, baseUrl).href;
        const result = {
          status: "staff_action_required" as const,
          operation,
          url,
          instruction: action.instruction,
        };
        yield* Console.log(
          json ? JSON.stringify(result) : `${result.instruction}\n${result.url}`
        );
      });
    const command =
      operation === "AdminCli.approveAuthentication" ||
      operation === "AdminCli.describeApproval"
        ? runCommand(printHandoff)
        : runAuthenticatedCommand((api, accessToken, json) =>
            Effect.gen(function* () {
              // Recheck the current administrator grant before handing off.
              // The browser receives no CLI token.
              yield* api.getOverview(accessToken);
              yield* printHandoff(json);
            })
          );
    return command;
  }).pipe(Command.withDescription(action.instruction));

/**
 * Compose the actual API command handlers with browser handoffs for the
 * staff operations the CLI API does not expose. Existing commands are reused
 * in the type-level port map and are not registered a second time.
 */
export const createStaffAdapter = (existingCommands: ExistingCommands) => {
  const handoffCommands: Record<
    string,
    Record<string, ReturnType<typeof createHandoffCommand>>
  > = {};
  const bindings = bindActions(
    staffHandoffs,
    (capability, operation, action) => {
      const existing = existingCommands.get(staffApiReference(operation));
      if (existing !== undefined) {
        return isCommandTuple(existing) ? existing[0] : existing;
      }

      const command = createHandoffCommand(operation, action);
      const operations = handoffCommands[capability] ?? {};
      operations[operation] = command;
      handoffCommands[capability] = operations;
      return command;
    }
  );

  const groups = Object.entries(handoffCommands).map(
    ([capability, operations]) =>
      Command.make(Strings.kebabCase(capability)).pipe(
        Command.withDescription(
          `Open protected Workspace pages for ${Strings.kebabCase(capability)} operations`
        ),
        Command.withSubcommands(Object.values(operations))
      )
  );

  return {
    bindings,
    command: Command.make("staff").pipe(
      Command.withDescription(
        "Open protected Workspace workflows the CLI API does not expose; existing API operations remain in their normal commands"
      ),
      Command.withSubcommands(groups)
    ),
  };
};

export type StaffBindings = ReturnType<typeof createStaffAdapter>["bindings"];
