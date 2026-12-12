import {
  type DiscoveryAdapter,
  type DiscoveryOperation,
  discoveryTools,
} from "@deskohub/workspace-ports";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Console, Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { DHW_VERSION } from "./build-info";
import { runCommand } from "./command-runtime";
import { DhwConfig } from "./config/dhw-config.service";

const decodeInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
);

/** Reuse the anonymous public API. The staff client's headers and session never enter these calls. */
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
          const { baseUrl } = yield* DhwConfig;
          const args = yield* decodeInput(input);
          const name = discoveryTools[operation];
          const response = yield* Effect.tryPromise(async (signal) => {
            const client = new Client(
              { name: "dhw", version: DHW_VERSION },
              { versionNegotiation: { mode: "auto" } }
            );
            try {
              await client.connect(
                new StreamableHTTPClientTransport(new URL("/api/mcp", baseUrl)),
                { signal }
              );
              if (schema) {
                const { tools } = await client.listTools({}, { signal });
                const tool = tools.find((item) => item.name === name);
                if (!tool)
                  throw new Error(
                    "This Workspace does not offer that operation."
                  );
                return {
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                };
              }
              const result = await client.callTool(
                { name, arguments: args },
                { signal }
              );
              if (result.isError)
                throw new Error(
                  "The public request failed. Check --schema and the selected Workspace."
                );
              return result.structuredContent ?? result.content;
            } finally {
              await client.close();
            }
          });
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
