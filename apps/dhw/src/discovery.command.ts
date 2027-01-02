import {
  type DiscoveryAdapter,
  type DiscoveryOperation,
  discoveryTools,
} from "@deskohub/workspace-ports";
import { Console, Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { InvalidMutationInputError, runCommand } from "./command-runtime";
import { rememberSentText } from "./error-reporting";
import { callPublicTool, PublicApiToolError, usePublicApi } from "./public-api";

const decodeInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
);

const discoveryCommand = (operation: DiscoveryOperation) =>
  Command.make(
    operation,
    {
      input: Flag.String("input").pipe(
        Flag.withDefault("{}"),
        Flag.withDescription("Public request arguments as a JSON object")
      ),
      schema: Flag.Boolean("schema").pipe(
        Flag.withDefault(false),
        Flag.withDescription(
          "Show the accepted arguments without calling the tool"
        )
      ),
    },
    ({ input, schema }) =>
      runCommand((json) =>
        Effect.gen(function* () {
          rememberSentText(input);
          const args = yield* decodeInput(input).pipe(
            Effect.mapError(
              () =>
                new InvalidMutationInputError({
                  message: "The --input value must be a JSON object.",
                })
            )
          );
          const name = discoveryTools[operation];
          const response = yield* usePublicApi(
            operation,
            async (client, signal) => {
              if (schema) {
                const { tools } = await client.listTools({}, { signal });
                const tool = tools.find((item) => item.name === name);
                if (!tool)
                  throw new PublicApiToolError({
                    message: "This Workspace does not offer that operation.",
                    operation,
                  });
                return {
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                };
              }
              const result = await callPublicTool(
                client,
                { name, arguments: args },
                signal,
                operation
              );
              return result.structuredContent ?? result.content;
            }
          );
          yield* Console.log(
            JSON.stringify(response, null, json ? undefined : 2)
          );
        })
      )
  ).pipe(
    Command.withDescription(
      `Read Workspace ${operation}. Use --schema for the request format.`
    )
  );

export const discoveryCommands = {
  offerings: discoveryCommand("offerings"),
  availability: discoveryCommand("availability"),
  quote: discoveryCommand("quote"),
} satisfies DiscoveryAdapter<ReturnType<typeof discoveryCommand>>;
