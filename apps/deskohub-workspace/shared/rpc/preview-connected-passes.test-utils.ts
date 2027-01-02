import { expect } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { customerPassesAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import { Effect, Schema } from "effect";
import {
  assertToolCallSucceeded,
  authorizeCustomerMcp,
  type CustomerConnection,
  decodeAgentToolError,
  expectOmittedScopeExcludesPasses,
} from "./preview-customer-authorization.test-utils";

const heldPassCommon = {
  pass_id: Schema.String,
  tier: Schema.String,
  valid_from: Schema.String,
  last_usable_date: Schema.String,
  status: Schema.String,
};

const decodeListPasses = Schema.decodeUnknownSync(
  Schema.Struct({
    passes: Schema.Array(
      Schema.Union([
        Schema.Struct({
          ...heldPassCommon,
          kind: Schema.Literal("entry-pack"),
          entries_left: Schema.Int,
        }),
        Schema.Struct({
          ...heldPassCommon,
          kind: Schema.Literal("unlimited"),
        }),
      ])
    ),
  })
);

const decodePassPurchaseResult = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ pay_url: Schema.String }),
    Schema.Struct({ status_url: Schema.String }),
  ])
);

const decodeCustomerActionHandoff = Schema.decodeUnknownSync(
  Schema.Struct({
    status: Schema.Literal("customer_action_required"),
    customer_url: Schema.String,
    instruction: Schema.String,
  })
);

const decodeSubscriptionHandoff = Schema.decodeUnknownSync(
  Schema.Struct({
    status: Schema.Literal("customer_action_required"),
    customer_url: Schema.String,
    instruction: Schema.String,
    renewals: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  })
);

export interface PassConnectionOptions {
  readonly passesEnabled?: boolean;
}

/**
 * Exercise a customer's minimal pass scope (`passes:manage`) consent and
 * pass MCP handoff through one installed preview deployment.
 */
export const connectPassCustomerMcp = (
  input: CustomerConnection & PassConnectionOptions
) =>
  Effect.gen(function* () {
    const passesEnabled = input.passesEnabled ?? true;
    yield* expectOmittedScopeExcludesPasses(input);
    const authorized = yield* authorizeCustomerMcp({
      ...input,
      scope: customerPassesAgentScope,
      probeTool: passesEnabled ? "list_passes" : "open_subscription",
    });

    if (passesEnabled) {
      for (const tool of [
        "start_pass_purchase",
        "open_pass_action",
        "open_subscription",
      ] as const) {
        yield* authorized.expectToolChallenge(tool, {
          status: 401,
          scope: customerPassesAgentScope,
          unauthenticated: true,
        });
      }
    }

    return {
      disconnect: authorized.disconnect,
      expectDisconnectRefused: authorized.expectDisconnectRefused,
      expectForeignMcpRejected: authorized.expectForeignMcpRejected,
      expectReservationToolsRefused: () =>
        Effect.gen(function* () {
          yield* authorized.expectToolChallenge("list_my_reservations", {
            status: 403,
            error: "insufficient_scope",
            scope: "reservations:read",
          });
          yield* authorized.expectToolChallenge("start_reservation", {
            status: 403,
            error: "insufficient_scope",
            scope: "reservations:create",
          });
          yield* authorized.expectToolChallenge("open_billing", {
            status: 403,
            error: "insufficient_scope",
            scope: "reservations:read",
          });
        }),
      expectCatalog: () =>
        authorized.withClient(async (mcpClient, signal) => {
          const serverVersion = mcpClient.getServerVersion();
          expect(serverVersion?.name).toBe("dh-workspace");
          expect(serverVersion?.websiteUrl).toBe(input.origin);
          const { tools } = await mcpClient.listTools({}, { signal });
          const names = tools.map((tool) => tool.name);
          expect(names.some((name) => name.startsWith("admin_"))).toBe(false);
          expect(names).toContain("open_subscription");
          for (const passTool of [
            "list_passes",
            "show_pass_access",
            "start_pass_purchase",
            "open_pass_action",
          ] as const) {
            if (passesEnabled) {
              expect(names).toContain(passTool);
            } else {
              expect(names).not.toContain(passTool);
            }
          }
        }),
      listPasses: (locale: SupportedLocale) =>
        authorized.withClient(async (mcpClient, signal) => {
          const reply = await mcpClient.callTool(
            { name: "list_passes", arguments: { locale } },
            { signal }
          );
          assertToolCallSucceeded("list_passes", reply);
          return decodeListPasses(reply.structuredContent);
        }),
      startPassPurchase: (purchase: {
        readonly locale: SupportedLocale;
        readonly purchaseRequestId: string;
        readonly product: {
          readonly kind: "entry-pack";
          readonly tier: "open-space";
          readonly size: 5 | 10;
        };
      }) =>
        authorized.withClient(async (mcpClient, signal) => {
          const reply = await mcpClient.callTool(
            {
              name: "start_pass_purchase",
              arguments: {
                locale: purchase.locale,
                purchase_request_id: purchase.purchaseRequestId,
                product: purchase.product,
              },
            },
            { signal }
          );
          assertToolCallSucceeded("start_pass_purchase", reply);
          return decodePassPurchaseResult(reply.structuredContent);
        }),
      openPassAction: (operation: string, locale: SupportedLocale) =>
        authorized.withClient(async (mcpClient, signal) => {
          const reply = await mcpClient.callTool(
            {
              name: "open_pass_action",
              arguments: { operation, locale },
            },
            { signal }
          );
          assertToolCallSucceeded("open_pass_action", reply);
          return decodeCustomerActionHandoff(reply.structuredContent);
        }),
      openSubscription: (
        operation: "start" | "status" | "cancelRenewal" | "changeCard",
        locale: SupportedLocale
      ) =>
        authorized.withClient(async (mcpClient, signal) => {
          const reply = await mcpClient.callTool(
            {
              name: "open_subscription",
              arguments: { operation, locale },
            },
            { signal }
          );
          assertToolCallSucceeded("open_subscription", reply);
          return decodeSubscriptionHandoff(reply.structuredContent);
        }),
      expectToolRefused: (
        name: string,
        args: Schema.JsonObject,
        expectedCode: ReturnType<typeof decodeAgentToolError>["error"]["code"]
      ) =>
        authorized.withClient(async (mcpClient, signal) => {
          const reply = await mcpClient.callTool(
            { name, arguments: args },
            { signal }
          );
          expect(reply.isError).toBe(true);
          const refusal = decodeAgentToolError(reply.structuredContent);
          expect(refusal.error.code).toBe(expectedCode);
        }),
      expectUnknownTool: (name: string, args: Schema.JsonObject) =>
        authorized.withClient(async (mcpClient, signal) => {
          let failed: unknown;
          try {
            await mcpClient.callTool({ name, arguments: args }, { signal });
          } catch (cause) {
            failed = cause;
          }
          expect(failed).toMatchObject({
            code: -32602,
          });
          expect(failed instanceof Error && failed.message.includes(name)).toBe(
            true
          );
        }),
    };
  });
