import { previewReservationHost } from "@deskohub/workspace-backend/features/customer-api/preview-reservation-host.test-utils";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  type DotyposOperation,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { ContainerAuthGateway } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { CustomerAgentTokenAuthority } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-client-directory.service";
import {
  type AgentToolView,
  AgentToolViewDocuments,
} from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { AgentToolsGatewayContainer } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-container";
import { AgentToolsGateway } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-gateway";
import { CustomerAgentCallServices } from "@deskohub/workspace-backend/features/agent-tools/customer-agent-caller";
import { reviewSampleOrderId } from "@deskohub/workspace-backend/features/review-accounts/backend/review-sample-order-id";
import type { AgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { count, eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import {
  customerAccounts,
  paymentAttempts,
  reviewAccountHolds,
  workspaceReservations,
} from "@/db/schema";
import {
  authOauthAccessToken,
  authOauthClient,
  authOauthConsent,
  authUser,
} from "@/db/schema/auth";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type PreviewReservationSpec,
  seedPreviewReservation,
} from "../customer-api/preview-reservation-host.test-utils";

const dotyposWriteOperations: ReadonlySet<DotyposOperation> =
  new Set<DotyposOperation>([
    "createReservation",
    "updateReservation",
    "cancelReservation",
    "setReservationStatusIfMatches",
    "setReservationStatusIf",
    "reassignReservationCustomerIfMatches",
    "confirmReservation",
    "restoreCancelledReservation",
    "createCustomer",
    "patchCustomer",
    "setCustomerDiscountGroup",
    "updateCustomerBillingDetails",
    "updateCustomerDetails",
    "updateCustomerProfile",
    "expireCustomer",
    "reactivateCustomer",
    "findOrCreateCustomer",
  ]);

const decodeMcpResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.optionalKey(
        Schema.Struct({
          isError: Schema.optionalKey(Schema.Boolean),
          structuredContent: Schema.optionalKey(Schema.Json),
          _meta: Schema.optionalKey(
            Schema.Record(Schema.String, Schema.Unknown)
          ),
        })
      ),
    })
  )
);

const parseMcpPayload = async (response: Response) => {
  const text = await response.text();
  const body = response.headers.get("content-type")?.includes("event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .at(-1)
    : text;
  if (!body) throw new Error("Missing JSON-RPC payload");
  return decodeMcpResponse(body);
};

const mcpToolCallRequest = ({
  url,
  name,
  args = {},
  token,
  protocolVersion,
  id = 1,
}: {
  readonly url: string;
  readonly name: string;
  readonly args?: Schema.Json;
  readonly token?: string;
  readonly protocolVersion?: string;
  readonly id?: number;
}) =>
  new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
      ...(protocolVersion !== undefined && {
        "mcp-protocol-version": protocolVersion,
      }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

const makeAgentToolsHost = async (
  database: WorkspacePostgresSuiteDatabase,
  spec: PreviewReservationSpec
) => {
  const host = previewReservationHost(
    database,
    spec,
    await seedPreviewReservation(database.db, spec)
  );
  const { db } = database;
  const resource = `${host.origin}/api/mcp`;
  const clientId = `https://assistant-${spec.label}.example.test/oauth-client.json`;
  const now = new Date();

  await Effect.runPromise(
    db.insert(authOauthClient).values({
      id: `oauth-client-${spec.label}-${crypto.randomUUID()}`,
      clientId,
      name: `Synthetic Assistant ${spec.label}`,
      redirectUris: [`https://assistant-${spec.label}.example.test/callback`],
      scopes: ["offerings:read", "reservations:read", "reservations:create"],
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
      requirePKCE: true,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
  );

  const issueGrant = async (
    accountId: CustomerAccountId,
    scopes: ReadonlyArray<AgentScope> = ["reservations:read"]
  ) => {
    const consentId = `consent-${crypto.randomUUID()}`;
    const token = `synthetic-agent-token-${crypto.randomUUID()}`;
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + 3_600_000);
    await Effect.runPromise(
      db.insert(authOauthConsent).values({
        id: consentId,
        clientId,
        userId: accountId,
        resources: [resource],
        scopes: [...scopes],
        createdAt: issuedAt,
        updatedAt: issuedAt,
      })
    );
    await Effect.runPromise(
      db.insert(authOauthAccessToken).values({
        id: `token-row-${crypto.randomUUID()}`,
        token,
        clientId,
        userId: accountId,
        consentId,
        resources: [resource],
        scopes: [...scopes],
        createdAt: issuedAt,
        expiresAt,
        revoked: null,
      })
    );
    return { token, consentId };
  };

  const revokeConsent = (consentId: string) =>
    Effect.runPromise(
      db.delete(authOauthConsent).where(eq(authOauthConsent.id, consentId))
    );

  const tokenChecks: string[] = [];
  let onTokenCheck: ((checkNumber: number) => Promise<void>) | undefined;

  const gateway = await Effect.runPromise(
    AgentToolsGateway.pipe(
      Effect.provide(
        AgentToolsGatewayContainer.pipe(
          Layer.provide(
            Layer.mergeAll(
              host.processLayer,
              Layer.succeed(
                AgentToolViewDocuments,
                new Map<AgentToolView["uri"], string>()
              ),
              Layer.succeed(ContainerAuthGateway, {
                publicOrigin: host.origin,
                handler: async () => new Response(null, { status: 404 }),
                isTrustedOrigin: async () => false,
              }),
              Layer.succeed(CustomerAgentTokenAuthority, {
                resource,
                validateAccessToken: async (token) => {
                  tokenChecks.push(token);
                  const checkNumber = tokenChecks.length;
                  const [row] = await Effect.runPromise(
                    db
                      .select()
                      .from(authOauthAccessToken)
                      .where(eq(authOauthAccessToken.token, token))
                  );
                  if (onTokenCheck) {
                    await onTokenCheck(checkNumber);
                  }
                  if (
                    !row ||
                    row.revoked !== null ||
                    row.userId === null ||
                    (row.expiresAt !== null && row.expiresAt <= new Date())
                  ) {
                    return { active: false };
                  }
                  return {
                    active: true,
                    sub: row.userId,
                    client_id: row.clientId,
                    scope: row.scopes.join(" "),
                    aud: row.resources ?? [],
                  };
                },
                findUser: async (accountId) => {
                  const [user] = await Effect.runPromise(
                    db.select().from(authUser).where(eq(authUser.id, accountId))
                  );
                  return user ?? null;
                },
              }),
              Layer.mock(CustomerAgentClientDirectory, {}),
              host.providersLayer,
              host.configLayer
            )
          )
        )
      )
    )
  );
  if (gateway === null) {
    throw new Error("Expected AgentToolsGatewayContainer to build a handler");
  }

  const authorGrant = await issueGrant(host.author.accountId, [
    "reservations:read",
  ]);

  const connectClient = async (token: string) => {
    const client = new Client(
      { name: `mcp-client-${spec.label}`, version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } }
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        fetch: (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          request.headers.set("authorization", `Bearer ${token}`);
          return gateway(request);
        },
      })
    );
    return client;
  };

  const callRaw = (input: {
    readonly name: string;
    readonly args?: Schema.Json;
    readonly token?: string;
    readonly protocolVersion?: string;
    readonly id?: number;
  }) => gateway(mcpToolCallRequest({ url: resource, ...input }));

  return {
    ...host,
    resource,
    gateway,
    authorGrant,
    tokenChecks,
    issueGrant,
    revokeConsent,
    setOnTokenCheck: (
      handler: ((checkNumber: number) => Promise<void>) | undefined
    ) => {
      onTokenCheck = handler;
    },
    connectClient,
    callRaw,
  };
};

const countBusinessRows = async (database: WorkspacePostgresSuiteDatabase) => {
  const { db } = database;
  const [[reservations], [attempts], [reviewHolds]] = await Promise.all([
    Effect.runPromise(db.select({ n: count() }).from(workspaceReservations)),
    Effect.runPromise(db.select({ n: count() }).from(paymentAttempts)),
    Effect.runPromise(db.select({ n: count() }).from(reviewAccountHolds)),
  ]);
  return {
    reservations: reservations?.n ?? 0,
    attempts: attempts?.n ?? 0,
    reviewHolds: reviewHolds?.n ?? 0,
  };
};

const suiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "agent_tools_container"
);

describe.skipIf(!suiteDatabase)(
  "AgentToolsGatewayContainer connected-assistant reservations on disposable Postgres",
  () => {
    if (!suiteDatabase) return;
    const { db } = suiteDatabase;

    afterAll(() => suiteDatabase.close());

    test("isolates concurrent and interleaved list_my_reservations and get_reservation_status across two installed hosts on separate Postgres databases", async () => {
      const leftDb = requireTestDatabase(
        await createWorkspacePostgresSuiteDatabase("agent_host_left")
      );
      try {
        const rightDb = requireTestDatabase(
          await createWorkspacePostgresSuiteDatabase("agent_host_right")
        );
        try {
          const hostA = await makeAgentToolsHost(leftDb, {
            label: "alpha",
            prNumber: 9201,
            priceMinor: 39_000,
            reservedFrom: "2099-06-01T08:00:00Z",
            reservedUntil: "2099-06-01T16:00:00Z",
          });
          const hostB = await makeAgentToolsHost(rightDb, {
            label: "beta",
            prNumber: 9202,
            priceMinor: 49_000,
            reservedFrom: "2099-06-02T08:00:00Z",
            reservedUntil: "2099-06-02T16:00:00Z",
          });

          const clientA = await hostA.connectClient(hostA.authorGrant.token);
          const clientB = await hostB.connectClient(hostB.authorGrant.token);
          try {
            const [listedToolsA, listedToolsB] = await Promise.all([
              clientA.listTools(),
              clientB.listTools(),
            ]);
            expect(listedToolsA.tools.map((tool) => tool.name)).toEqual(
              expect.arrayContaining([
                "list_my_reservations",
                "get_reservation_status",
              ])
            );
            expect(listedToolsB.tools.map((tool) => tool.name)).toEqual(
              expect.arrayContaining([
                "list_my_reservations",
                "get_reservation_status",
              ])
            );

            // Concurrent calls across both installed hosts.
            const [listA, statusB, statusA, listB] = await Promise.all([
              clientA.callTool({ name: "list_my_reservations", arguments: {} }),
              clientB.callTool({
                name: "get_reservation_status",
                arguments: { order_id: hostB.orderId },
              }),
              clientA.callTool({
                name: "get_reservation_status",
                arguments: { order_id: hostA.orderId },
              }),
              clientB.callTool({ name: "list_my_reservations", arguments: {} }),
            ]);

            expect(listA.isError).not.toBe(true);
            expect(listA.structuredContent).toEqual({
              current: [
                expect.objectContaining({
                  order_id: hostA.orderId,
                  family: "cowork",
                  tier: "basic",
                  stay: "day",
                  starts_at: hostA.reservedFrom.toString(),
                  ends_at: hostA.reservedUntil.toString(),
                  status: "confirmed",
                  party: "own",
                }),
              ],
              past: [],
              unavailable: [],
            });

            expect(listB.isError).not.toBe(true);
            expect(listB.structuredContent).toEqual({
              current: [
                expect.objectContaining({
                  order_id: hostB.orderId,
                  family: "cowork",
                  tier: "basic",
                  stay: "day",
                  starts_at: hostB.reservedFrom.toString(),
                  ends_at: hostB.reservedUntil.toString(),
                  status: "confirmed",
                  party: "own",
                }),
              ],
              past: [],
              unavailable: [],
            });

            expect(statusA.isError).not.toBe(true);
            expect(statusA.structuredContent).toEqual(
              expect.objectContaining({
                order_id: hostA.orderId,
                family: "cowork",
                status: "fulfilled",
                payment_status: "paid",
                fulfillment_status: "fulfilled",
                starts_at: hostA.reservedFrom.toString(),
                ends_at: hostA.reservedUntil.toString(),
                stay: "day",
                total: { amount: 390, currency: "CZK" },
                status_url: `${hostA.origin}/reservation/status/${hostA.orderId}`,
              })
            );

            expect(statusB.isError).not.toBe(true);
            expect(statusB.structuredContent).toEqual(
              expect.objectContaining({
                order_id: hostB.orderId,
                family: "cowork",
                status: "fulfilled",
                payment_status: "paid",
                fulfillment_status: "fulfilled",
                starts_at: hostB.reservedFrom.toString(),
                ends_at: hostB.reservedUntil.toString(),
                stay: "day",
                total: { amount: 490, currency: "CZK" },
                status_url: `${hostB.origin}/reservation/status/${hostB.orderId}`,
              })
            );

            // Interleaved 2025-era streamable call and cross-PR order denial.
            const legacyA = await hostA.callRaw({
              name: "list_my_reservations",
              token: hostA.authorGrant.token,
              protocolVersion: "2025-11-25",
            });
            expect(legacyA.status).toBe(200);
            expect(legacyA.headers.get("content-type")).toContain(
              "text/event-stream"
            );
            const legacyPayload = await parseMcpPayload(legacyA);
            expect(legacyPayload.result?.isError).not.toBe(true);
            expect(legacyPayload.result?.structuredContent).toEqual({
              current: [expect.objectContaining({ order_id: hostA.orderId })],
              past: [],
              unavailable: [],
            });

            const crossAToB = await clientA.callTool({
              name: "get_reservation_status",
              arguments: { order_id: hostB.orderId },
            });
            expect(crossAToB.isError).toBe(true);
            expect(crossAToB.structuredContent).toEqual(
              expect.objectContaining({
                error: expect.objectContaining({
                  code: "reservation_not_found",
                }),
              })
            );

            const crossBToA = await clientB.callTool({
              name: "get_reservation_status",
              arguments: { order_id: hostA.orderId },
            });
            expect(crossBToA.isError).toBe(true);
            expect(crossBToA.structuredContent).toEqual(
              expect.objectContaining({
                error: expect.objectContaining({
                  code: "reservation_not_found",
                }),
              })
            );

            // Cross-PR bearer token is refused with 401 invalid_token.
            const crossToken = await hostB.callRaw({
              name: "list_my_reservations",
              token: hostA.authorGrant.token,
            });
            expect(crossToken.status).toBe(401);
            expect(crossToken.headers.get("www-authenticate")).toContain(
              'error="invalid_token"'
            );

            expect(hostA.builds.dotypos).toBeGreaterThan(0);
            expect(hostB.builds.dotypos).toBeGreaterThan(0);
            expect(hostA.tokenChecks.length).toBeGreaterThanOrEqual(4);
            expect(hostB.tokenChecks.length).toBeGreaterThanOrEqual(4);
          } finally {
            await Promise.all([clientA.close(), clientB.close()]);
          }
        } finally {
          await rightDb.close();
        }
      } finally {
        await leftDb.close();
      }
    }, 30_000);

    test("denies bystanders and inactive accounts, serves a legitimate caller with no bookings, and auto-links an unlinked recipient on status lookup", async () => {
      const recipientEmail = testEmailAddress(
        `agent-recipient-${crypto.randomUUID()}`
      );
      const emptyCustomerId = DotyposCustomerIdSchema.make(
        `cust-empty-${crypto.randomUUID()}`
      );
      const emptyCustomerEmail = testEmailAddress(
        `agent-empty-${crypto.randomUUID()}`
      );
      const host = await makeAgentToolsHost(suiteDatabase, {
        label: "caller-policies",
        prNumber: 9203,
        priceMinor: 55_000,
        reservedFrom: "2099-06-03T08:00:00Z",
        reservedUntil: "2099-06-03T16:00:00Z",
        authorLinked: false,
        customerEmail: recipientEmail,
        extraCustomers: [{ id: emptyCustomerId, email: emptyCustomerEmail }],
      });

      const emptyCaller = await Effect.runPromise(
        workspaceFixtures(db).account("agent-empty-caller", {
          email: emptyCustomerEmail,
          linkedCustomer: emptyCustomerId,
        })
      );
      const emptyGrant = await host.issueGrant(emptyCaller.accountId);

      const bystander = await Effect.runPromise(
        workspaceFixtures(db).account("agent-bystander", {
          linkedCustomer: DotyposCustomerIdSchema.make(
            `cust-bystander-${crypto.randomUUID()}`
          ),
        })
      );
      const bystanderGrant = await host.issueGrant(bystander.accountId);

      const recipient = await Effect.runPromise(
        workspaceFixtures(db).account("agent-unlinked-recipient", {
          email: recipientEmail,
        })
      );
      const recipientGrant = await host.issueGrant(recipient.accountId);

      const deleting = await Effect.runPromise(
        workspaceFixtures(db).account("agent-deleting", {
          deletionRequested: true,
        })
      );
      const deletingGrant = await host.issueGrant(deleting.accountId);

      const unverified = await Effect.runPromise(
        workspaceFixtures(db).account("agent-unverified", {
          verified: false,
        })
      );
      const unverifiedGrant = await host.issueGrant(unverified.accountId);

      // Legitimate linked caller with no bookings receives empty groups.
      const emptyClient = await host.connectClient(emptyGrant.token);
      try {
        const emptyList = await emptyClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(emptyList.isError).not.toBe(true);
        expect(emptyList.structuredContent).toEqual({
          current: [],
          past: [],
          unavailable: [],
        });
      } finally {
        await emptyClient.close();
      }

      // Bystander cannot see the host's reservation in list or status.
      const bystanderClient = await host.connectClient(bystanderGrant.token);
      try {
        const bystanderList = await bystanderClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(bystanderList.isError).not.toBe(true);
        expect(bystanderList.structuredContent).toEqual({
          current: [],
          past: [],
          unavailable: [],
        });

        const bystanderStatus = await bystanderClient.callTool({
          name: "get_reservation_status",
          arguments: { order_id: host.orderId },
        });
        expect(bystanderStatus.isError).toBe(true);
        expect(bystanderStatus.structuredContent).toEqual(
          expect.objectContaining({
            error: expect.objectContaining({ code: "reservation_not_found" }),
          })
        );
      } finally {
        await bystanderClient.close();
      }

      // Unlinked non-author recipient resolves through real advisory lock and scoped Dotypos.
      const recipientClient = await host.connectClient(recipientGrant.token);
      try {
        const recipientStatus = await recipientClient.callTool({
          name: "get_reservation_status",
          arguments: { order_id: host.orderId },
        });
        expect(recipientStatus.isError).not.toBe(true);
        expect(recipientStatus.structuredContent).toEqual(
          expect.objectContaining({
            order_id: host.orderId,
            family: "cowork",
            status: "fulfilled",
            payment_status: "paid",
            fulfillment_status: "fulfilled",
            status_url: `${host.origin}/reservation/status/${host.orderId}`,
          })
        );
        const serialized = JSON.stringify(recipientStatus);
        expect(serialized).not.toContain(recipientEmail);
        expect(serialized).not.toContain("+420123456789");
      } finally {
        await recipientClient.close();
      }

      expect(
        host.lockCalls.some(([, key]) => key === recipient.accountId)
      ).toBe(true);
      expect(host.findCustomerCalls).toEqual([recipientEmail]);
      const [persisted] = await Effect.runPromise(
        db
          .select({ dotyposCustomerId: customerAccounts.dotyposCustomerId })
          .from(customerAccounts)
          .where(eq(customerAccounts.id, recipient.accountId))
      );
      expect(persisted?.dotyposCustomerId).toBe(host.customerId);

      // Deletion-pending and unverified accounts are rejected by real session decode.
      const deletingResponse = await host.callRaw({
        name: "list_my_reservations",
        token: deletingGrant.token,
      });
      expect(deletingResponse.status).toBe(401);
      expect(deletingResponse.headers.get("www-authenticate")).toContain(
        'error="invalid_token"'
      );

      const unverifiedResponse = await host.callRaw({
        name: "list_my_reservations",
        token: unverifiedGrant.token,
      });
      expect(unverifiedResponse.status).toBe(401);
      expect(unverifiedResponse.headers.get("www-authenticate")).toContain(
        'error="invalid_token"'
      );
    }, 30_000);

    test("serves review-account sandbox history and status from Postgres without calling Dotypos and isolates bystanders", async () => {
      const host = await makeAgentToolsHost(suiteDatabase, {
        label: "review-sandbox",
        prNumber: 9204,
        priceMinor: 39_000,
        reservedFrom: "2099-06-04T08:00:00Z",
        reservedUntil: "2099-06-04T16:00:00Z",
      });
      const reviewAccount = await Effect.runPromise(
        workspaceFixtures(db).account("agent-review", { review: true })
      );
      const reviewGrant = await host.issueGrant(reviewAccount.accountId);

      const bystander = await Effect.runPromise(
        workspaceFixtures(db).account("agent-review-bystander", {
          linkedCustomer: DotyposCustomerIdSchema.make(
            `cust-review-bystander-${crypto.randomUUID()}`
          ),
        })
      );
      const bystanderGrant = await host.issueGrant(bystander.accountId);

      const sampleOrderId = reviewSampleOrderId(
        reviewAccount.accountId,
        "past-cowork-day"
      );

      const reviewClient = await host.connectClient(reviewGrant.token);
      try {
        const list = await reviewClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(list.isError).not.toBe(true);
        expect(list.structuredContent).toEqual({
          current: [
            expect.objectContaining({
              order_id: expect.stringMatching(/^review-sample-/),
              party: "own",
            }),
          ],
          past: [
            expect.objectContaining({
              order_id: expect.stringMatching(/^review-sample-/),
              party: "own",
            }),
          ],
          unavailable: [],
        });

        const status = await reviewClient.callTool({
          name: "get_reservation_status",
          arguments: { order_id: sampleOrderId },
        });
        expect(status.isError).not.toBe(true);
        expect(status.structuredContent).toEqual(
          expect.objectContaining({
            order_id: sampleOrderId,
            family: "cowork",
            status: "fulfilled",
            status_url: `${host.origin}/reservation/status/${sampleOrderId}`,
          })
        );
      } finally {
        await reviewClient.close();
      }

      // Review sandbox reads Postgres and never calls Dotypos.
      expect(host.dotyposOperations).toEqual([]);
      expect(host.findCustomerCalls).toEqual([]);

      const bystanderClient = await host.connectClient(bystanderGrant.token);
      try {
        const denied = await bystanderClient.callTool({
          name: "get_reservation_status",
          arguments: { order_id: sampleOrderId },
        });
        expect(denied.isError).toBe(true);
        expect(denied.structuredContent).toEqual(
          expect.objectContaining({
            error: expect.objectContaining({ code: "reservation_not_found" }),
          })
        );
      } finally {
        await bystanderClient.close();
      }
    }, 30_000);

    test("enforces OAuth scope checks and guarantees no writes under read-only consent", async () => {
      const unlinkedEmail = testEmailAddress(
        `agent-readonly-unlinked-${crypto.randomUUID()}`
      );
      const host = await makeAgentToolsHost(suiteDatabase, {
        label: "scopes-readonly",
        prNumber: 9205,
        priceMinor: 49_000,
        reservedFrom: "2099-06-05T08:00:00Z",
        reservedUntil: "2099-06-05T16:00:00Z",
        extraCustomers: [
          {
            id: DotyposCustomerIdSchema.make(
              `cust-readonly-unlinked-${crypto.randomUUID()}`
            ),
            email: unlinkedEmail,
          },
        ],
      });

      const createOnlyGrant = await host.issueGrant(host.author.accountId, [
        "reservations:create",
      ]);
      const unlinkedAccount = await Effect.runPromise(
        workspaceFixtures(db).account("agent-readonly-unlinked", {
          email: unlinkedEmail,
        })
      );
      const unlinkedReadOnlyGrant = await host.issueGrant(
        unlinkedAccount.accountId,
        ["reservations:read"]
      );

      const countsBefore = await countBusinessRows(suiteDatabase);

      // Missing bearer token -> 401 challenge with reservations:read scope.
      const missingToken = await host.callRaw({
        name: "list_my_reservations",
      });
      expect(missingToken.status).toBe(401);
      expect(missingToken.headers.get("www-authenticate")).toContain("Bearer");
      expect(missingToken.headers.get("www-authenticate")).toContain(
        "reservations:read"
      );
      const missingPayload = await parseMcpPayload(missingToken);
      expect(missingPayload.result?.isError).toBe(true);
      expect(missingPayload.result?._meta).toEqual(
        expect.objectContaining({
          "mcp/www_authenticate": expect.any(Array),
        })
      );

      // Wrong scope (reservations:create only) -> 403 insufficient_scope on both read tools.
      for (const call of [
        { name: "list_my_reservations" },
        {
          name: "get_reservation_status",
          args: { order_id: host.orderId },
        },
      ]) {
        const wrongScope = await host.callRaw({
          ...call,
          token: createOnlyGrant.token,
        });
        expect(wrongScope.status).toBe(403);
        expect(wrongScope.headers.get("www-authenticate")).toContain(
          "insufficient_scope"
        );
        expect(wrongScope.headers.get("www-authenticate")).toContain(
          "reservations:read"
        );
      }

      // Read-only consent cannot invoke start_reservation (403 insufficient_scope).
      const writeAttempt = await host.callRaw({
        name: "start_reservation",
        args: { family: "cowork", date: "2099-06-15", tier: "basic" },
        token: host.authorGrant.token,
      });
      expect(writeAttempt.status).toBe(403);
      expect(writeAttempt.headers.get("www-authenticate")).toContain(
        "insufficient_scope"
      );
      expect(writeAttempt.headers.get("www-authenticate")).toContain(
        "reservations:create"
      );
      const writeAttemptPayload = await parseMcpPayload(writeAttempt);
      expect(writeAttemptPayload.result?.isError).toBe(true);
      expect(writeAttemptPayload.result?._meta).toEqual(
        expect.objectContaining({
          "mcp/www_authenticate": expect.any(Array),
        })
      );

      // Read-only list_my_reservations on an unlinked account never auto-links it.
      const unlinkedClient = await host.connectClient(
        unlinkedReadOnlyGrant.token
      );
      try {
        const unlinkedList = await unlinkedClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(unlinkedList.isError).not.toBe(true);
        expect(unlinkedList.structuredContent).toEqual({
          current: [],
          past: [],
          unavailable: [],
        });
      } finally {
        await unlinkedClient.close();
      }
      const [stillUnlinked] = await Effect.runPromise(
        db
          .select({ dotyposCustomerId: customerAccounts.dotyposCustomerId })
          .from(customerAccounts)
          .where(eq(customerAccounts.id, unlinkedAccount.accountId))
      );
      expect(stillUnlinked?.dotyposCustomerId).toBeNull();
      expect(host.findCustomerCalls).toEqual([]);

      // Read-only list + status on the linked author succeed without any DB or Dotypos writes.
      const authorClient = await host.connectClient(host.authorGrant.token);
      try {
        const listed = await authorClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(listed.isError).not.toBe(true);
        const status = await authorClient.callTool({
          name: "get_reservation_status",
          arguments: { order_id: host.orderId },
        });
        expect(status.isError).not.toBe(true);
      } finally {
        await authorClient.close();
      }

      const countsAfter = await countBusinessRows(suiteDatabase);
      expect(countsAfter).toEqual(countsBefore);
      expect(
        host.dotyposOperations.filter((op) => dotyposWriteOperations.has(op))
      ).toEqual([]);
    }, 30_000);

    test("stops serving immediately when consent is revoked after initial success and re-verifies mid-call", async () => {
      const host = await makeAgentToolsHost(suiteDatabase, {
        label: "revoke-consent",
        prNumber: 9206,
        priceMinor: 49_000,
        reservedFrom: "2099-06-06T08:00:00Z",
        reservedUntil: "2099-06-06T16:00:00Z",
      });

      const initialChecksBefore = host.tokenChecks.length;
      const client = await host.connectClient(host.authorGrant.token);
      try {
        const listBefore = await client.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(listBefore.isError).not.toBe(true);

        const statusBefore = await client.callTool({
          name: "get_reservation_status",
          arguments: { order_id: host.orderId },
        });
        expect(statusBefore.isError).not.toBe(true);
      } finally {
        await client.close();
      }
      expect(
        host.tokenChecks.length - initialChecksBefore
      ).toBeGreaterThanOrEqual(4);

      // Delete the real consent row in Postgres; ON DELETE CASCADE removes its access token.
      await host.revokeConsent(host.authorGrant.consentId);
      const remainingTokens = await Effect.runPromise(
        db
          .select({ id: authOauthAccessToken.id })
          .from(authOauthAccessToken)
          .where(eq(authOauthAccessToken.token, host.authorGrant.token))
      );
      expect(remainingTokens).toEqual([]);

      const afterRevokeList = await host.callRaw({
        name: "list_my_reservations",
        token: host.authorGrant.token,
      });
      expect(afterRevokeList.status).toBe(401);
      expect(afterRevokeList.headers.get("www-authenticate")).toContain(
        'error="invalid_token"'
      );

      const afterRevokeStatus = await host.callRaw({
        name: "get_reservation_status",
        args: { order_id: host.orderId },
        token: host.authorGrant.token,
      });
      expect(afterRevokeStatus.status).toBe(401);
      expect(afterRevokeStatus.headers.get("www-authenticate")).toContain(
        'error="invalid_token"'
      );

      // Mid-call revocation: HTTP auth succeeds, then consent is deleted before account re-verification.
      const midCallStatusGrant = await host.issueGrant(host.author.accountId);
      const statusStartCheck = host.tokenChecks.length;
      host.setOnTokenCheck(async (checkNumber) => {
        if (checkNumber === statusStartCheck + 1) {
          await host.revokeConsent(midCallStatusGrant.consentId);
        }
      });
      try {
        const midRevokedStatus = await parseMcpPayload(
          await host.callRaw({
            name: "get_reservation_status",
            args: { order_id: host.orderId },
            token: midCallStatusGrant.token,
            protocolVersion: "2025-11-25",
          })
        );
        expect(midRevokedStatus.result?.isError).toBe(true);
        expect(midRevokedStatus.result?.structuredContent).toEqual(
          expect.objectContaining({
            error: expect.objectContaining({ code: "reservation_not_found" }),
          })
        );
        expect(
          host.tokenChecks.length - statusStartCheck
        ).toBeGreaterThanOrEqual(2);
      } finally {
        host.setOnTokenCheck(undefined);
      }

      const midCallListGrant = await host.issueGrant(host.author.accountId);
      const listStartCheck = host.tokenChecks.length;
      host.setOnTokenCheck(async (checkNumber) => {
        if (checkNumber === listStartCheck + 1) {
          await host.revokeConsent(midCallListGrant.consentId);
        }
      });
      try {
        const midRevokedList = await parseMcpPayload(
          await host.callRaw({
            name: "list_my_reservations",
            token: midCallListGrant.token,
            protocolVersion: "2025-11-25",
          })
        );
        expect(midRevokedList.result?.isError).toBe(true);
        expect(midRevokedList.result?.structuredContent).toEqual(
          expect.objectContaining({
            error: expect.objectContaining({ code: "account_unavailable" }),
          })
        );
        const listChecks = host.tokenChecks.length - listStartCheck;
        expect(listChecks).toBeGreaterThanOrEqual(2);
      } finally {
        host.setOnTokenCheck(undefined);
      }
    }, 30_000);

    test("fails closed on missing host provider configuration without ambient fallback and keeps list lazy and standalone default intact", async () => {
      // list_my_reservations succeeds without checkout pay-state keys or status/calendar providers.
      const listOnlyHost = await makeAgentToolsHost(suiteDatabase, {
        label: "list-lazy",
        prNumber: 9207,
        priceMinor: 39_000,
        reservedFrom: "2099-06-07T08:00:00Z",
        reservedUntil: "2099-06-07T16:00:00Z",
        includeStatusProviders: false,
        includePayStateKeys: false,
      });
      const listOnlyClient = await listOnlyHost.connectClient(
        listOnlyHost.authorGrant.token
      );
      try {
        const listed = await listOnlyClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(listed.isError).not.toBe(true);
        expect(listed.structuredContent).toEqual({
          current: [
            expect.objectContaining({ order_id: listOnlyHost.orderId }),
          ],
          past: [],
          unavailable: [],
        });
        expect(listOnlyHost.builds.calendar).toBe(0);
        expect(listOnlyHost.builds.calendarResources).toBe(0);
      } finally {
        await listOnlyClient.close();
      }

      // Preview host omitting Dotypos fails closed even when ambient DOTYPOS_* settings exist.
      const omittedDotypos = await makeAgentToolsHost(suiteDatabase, {
        label: "omitted-dotypos",
        prNumber: 9208,
        priceMinor: 49_000,
        reservedFrom: "2099-06-08T08:00:00Z",
        reservedUntil: "2099-06-08T16:00:00Z",
        previewProviders: "dotypos-omitted",
        extraSettings: {
          DOTYPOS_API_URL: "https://dotypos-unused.example.test",
          DOTYPOS_BRANCH_ID: "branch-unused",
          DOTYPOS_CLIENT_ID: "client-unused",
          DOTYPOS_CLIENT_SECRET: "secret-unused",
          DOTYPOS_CLOUD_ID: "cloud-unused",
          DOTYPOS_EMPLOYEE_ID: "employee-unused",
          DOTYPOS_REFRESH_TOKEN: "refresh-unused",
        },
      });
      const omittedClient = await omittedDotypos.connectClient(
        omittedDotypos.authorGrant.token
      );
      try {
        const failedPreview = await omittedClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(failedPreview.isError).toBe(true);
        expect(failedPreview.structuredContent).toEqual(
          expect.objectContaining({
            error: expect.objectContaining({
              code: "reservations_unavailable",
            }),
          })
        );
      } finally {
        await omittedClient.close();
      }

      // Ordinary unconfigured host without PreviewExternalProviders or Dotypos settings fails closed.
      const unconfigured = await makeAgentToolsHost(suiteDatabase, {
        label: "ordinary-unconfigured",
        prNumber: 9209,
        priceMinor: 49_000,
        reservedFrom: "2099-06-09T08:00:00Z",
        reservedUntil: "2099-06-09T16:00:00Z",
        previewProviders: "absent",
      });
      const unconfiguredClient = await unconfigured.connectClient(
        unconfigured.authorGrant.token
      );
      try {
        const failedOrdinary = await unconfiguredClient.callTool({
          name: "list_my_reservations",
          arguments: {},
        });
        expect(failedOrdinary.isError).toBe(true);
        expect(failedOrdinary.structuredContent).toEqual(
          expect.objectContaining({
            error: expect.objectContaining({
              code: "reservations_unavailable",
            }),
          })
        );
      } finally {
        await unconfiguredClient.close();
      }

      // Outside AgentToolsGatewayContainer, the default CustomerAgentCallServices remains intact.
      const defaultCallServices = await Effect.runPromise(
        CustomerAgentCallServices
      );
      expect(
        Layer.isLayer(
          defaultCallServices.forCaller({
            accessToken: "synthetic-default-token",
            grant: {
              accountId: customerAccountIdSchema.make("account-default"),
              clientId: customerAgentClientIdSchema.make(
                "https://client.example.test/metadata.json"
              ),
              scopes: new Set<AgentScope>(["reservations:read"]),
            },
          })
        )
      ).toBe(true);
    }, 30_000);
  }
);
