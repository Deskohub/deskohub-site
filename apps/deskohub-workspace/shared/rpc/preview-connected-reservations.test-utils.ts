import { expect } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { customerPassesAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import {
  agentToolMoneySchema,
  toAgentToolMoney,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationStatusPath } from "@deskohub/workspace-domain/features/reservation/routes";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Effect, Schema } from "effect";
import {
  assertToolCallSucceeded,
  authorizeCustomerMcp,
  type CustomerConnection,
  createPreviewMcpAgentRegistry,
  decodeAgentToolError,
  type PreviewOAuthDiscovery,
  type SyntheticPreviewOAuthAgent,
} from "./preview-customer-authorization.test-utils";

export {
  createPreviewMcpAgentRegistry,
  type PreviewOAuthDiscovery,
  type SyntheticPreviewOAuthAgent,
};

const readOnlyReservationScope = "reservations:read" as const;

const reservationTimes = {
  starts_at: Schema.String,
  ends_at: Schema.String,
};

const decodeListMyReservations = Schema.decodeUnknownSync(
  Schema.Struct({
    current: Schema.Array(
      Schema.Struct({
        ...reservationTimes,
        order_id: Schema.String,
        family: Schema.Literal("cowork"),
        tier: Schema.Literal("open-space"),
        stay: Schema.Literal("day"),
        seats: Schema.Literal(1),
        status: Schema.Literal("confirmed"),
        party: Schema.Literal("own"),
      })
    ),
    past: Schema.Array(Schema.Unknown),
    unavailable: Schema.Array(Schema.Unknown),
  })
);

const decodeReservationStatus = Schema.decodeUnknownSync(
  Schema.Struct({
    ...reservationTimes,
    order_id: Schema.String,
    family: Schema.Literal("cowork"),
    status: Schema.Literal("fulfilled"),
    payment_status: Schema.Literal("paid"),
    fulfillment_status: Schema.Literal("fulfilled"),
    stay: Schema.Literal("day"),
    total: agentToolMoneySchema,
    status_url: Schema.String,
  })
);

const expectReadOnlyToolCatalog = (
  tools: ReadonlyArray<{ readonly name: string }>
) => {
  const names = tools.map((tool) => tool.name);
  expect(names).toContain("list_my_reservations");
  expect(names).toContain("get_reservation_status");
  expect(names.some((name) => name.startsWith("admin_"))).toBe(false);
};

/** Exercise a customer's consent and reservation reads through one deployment.
 * Keep the issued access token inside the transport. */
export const connectReadOnlyCustomerMcp = (input: CustomerConnection) =>
  Effect.gen(function* () {
    const authorized = yield* authorizeCustomerMcp({
      ...input,
      scope: readOnlyReservationScope,
      probeTool: "list_my_reservations",
    });

    return {
      disconnect: authorized.disconnect,
      expectForeignMcpRejected: authorized.expectForeignMcpRejected,
      expectReservations: (expected: {
        readonly orderId: WorkspaceReservationId;
        readonly locale: SupportedLocale;
        readonly booking?: {
          readonly expectedPrice: Money;
          readonly interval: {
            readonly start: Temporal.Instant;
            readonly end: Temporal.Instant;
          };
        };
      }) =>
        authorized.withClient(async (mcpClient, signal) => {
          const { orderId, locale, booking } = expected;
          const serverVersion = mcpClient.getServerVersion();
          expect(serverVersion?.name).toBe("dh-workspace");
          expect(serverVersion?.websiteUrl).toBe(input.origin);
          const { tools } = await mcpClient.listTools({}, { signal });
          expectReadOnlyToolCatalog(tools);

          const listReply = await mcpClient.callTool(
            { name: "list_my_reservations", arguments: { locale } },
            { signal }
          );
          assertToolCallSucceeded("list_my_reservations", listReply);
          const list = decodeListMyReservations(listReply.structuredContent);
          expect(list.past).toEqual([]);
          expect(list.unavailable).toEqual([]);

          const statusReply = await mcpClient.callTool(
            {
              name: "get_reservation_status",
              arguments: { order_id: orderId, locale },
            },
            { signal }
          );
          if (!booking) {
            expect(list.current).toEqual([]);
            expect(statusReply.isError).toBe(true);
            const refusal = decodeAgentToolError(statusReply.structuredContent);
            expect(refusal.error.code).toBe("reservation_not_found");
            return;
          }
          assertToolCallSucceeded("get_reservation_status", statusReply);
          const status = decodeReservationStatus(statusReply.structuredContent);
          expect(list.current).toHaveLength(1);
          const [reservation] = list.current;
          if (!reservation) throw new Error("Missing cowork reservation");
          for (const observed of [reservation, status]) {
            expect(observed.order_id).toBe(orderId);
            expect(
              booking.interval.start.equals(
                Temporal.Instant.from(observed.starts_at)
              )
            ).toBe(true);
            expect(
              booking.interval.end.equals(
                Temporal.Instant.from(observed.ends_at)
              )
            ).toBe(true);
          }
          expect(status.total).toEqual(toAgentToolMoney(booking.expectedPrice));
          expect(status.status_url).toBe(
            new URL(
              `${reservationStatusPath}/${encodeURIComponent(orderId)}`,
              input.origin
            ).href
          );
        }),
      expectWriteToolRefused: () =>
        authorized.expectToolChallenge("start_reservation", {
          status: 403,
          error: "insufficient_scope",
          scope: "reservations:create",
        }),
      expectPassToolsRefused: () =>
        Effect.gen(function* () {
          for (const tool of [
            "list_passes",
            "start_pass_purchase",
            "open_pass_action",
            "open_subscription",
          ] as const) {
            yield* authorized.expectToolChallenge(tool, {
              status: 403,
              error: "insufficient_scope",
              scope: customerPassesAgentScope,
            });
          }
        }),
    };
  });
