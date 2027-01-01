import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { CliSessionAdministration } from "@deskohub/workspace-admin-api";
import * as bookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import {
  administrationAgentScope,
  customerPassesAgentScope,
} from "@deskohub/workspace-domain/features/account/agent-scopes";
import type { Tool } from "@modelcontextprotocol/client";
import { asc, eq } from "drizzle-orm";
import { Effect, Predicate, Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import {
  administrationActions,
  administratorAssistantConnections,
  cliMutationRequests,
  cliSessions,
  customerAccounts,
} from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { authUser } from "@/db/schema/auth";
import { getSearchParamsRecord } from "@/shared/utils/search-params";
import {
  callInstalledCli,
  seedSyntheticCliSession,
} from "./preview-cli-session.test-utils";
import {
  assertToolCallSucceeded,
  authorizeAgentMcp,
  expectBrowserCookieMcpRefusesAdmin,
  expectConsentRefused,
  expectForeignOAuthSessionRejected,
} from "./preview-customer-authorization.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

const locale = "en-US";
const reservationReadScope = "reservations:read" as const;
const adminRequestedScopes = [
  reservationReadScope,
  administrationAgentScope,
] as const;
const listSessionsTool = "admin_list_sessions";
const revokeSessionTool = "admin_revoke_session";
const staffWorkflowTool = "admin_open_staff_workflow";
const revokePreviewRead = "administration.listSessions";
const adminConsentMarker = "customer-agent-consent-administration";

const isAdministrationTool = (tool: Pick<Tool, "name">) =>
  tool.name.startsWith("admin_");

const cliSessionsSchema = Schema.Array(CliSessionAdministration);
const readCliList = Schema.decodeUnknownSync(cliSessionsSchema);

const checkCliList = Effect.fnUntraced(function* (
  routes: PreviewRoutes,
  origin: string,
  session: Effect.Success<ReturnType<typeof seedSyntheticCliSession>>,
  expected: 200 | 401
) {
  const response = yield* callInstalledCli(
    routes,
    origin,
    session.credential,
    "sessions",
    "GET"
  );
  expect(response.status).toBe(expected);
  if (expected === 200) {
    const sessions = readCliList(yield* Effect.promise(() => response.json()));
    expect(sessions.map((item) => item.id)).toEqual([session.id]);
  }
});

const decodeListSessions = Schema.decodeUnknownSync(
  Schema.Struct({
    items: cliSessionsSchema,
  })
);

const decodeRevokePreview = Schema.decodeUnknownSync(
  Schema.Struct({
    outcome: Schema.Literal("confirmation-required"),
    operation: Schema.Literal(revokeSessionTool),
    input: Schema.Struct({
      sessionId: Schema.String,
    }),
    current: Schema.Struct({
      [revokePreviewRead]: Schema.Struct({
        items: cliSessionsSchema,
      }),
    }),
  })
);

const decodeReservationList = Schema.decodeUnknownSync(
  Schema.Struct({
    current: Schema.Array(Schema.Unknown),
    past: Schema.Array(Schema.Unknown),
    unavailable: Schema.Array(Schema.Unknown),
  })
);

const assertAdminCatalogOrdering = (tools: readonly Tool[]) => {
  const customerTools = tools.filter((tool) => !isAdministrationTool(tool));
  const adminTools = tools.filter(isAdministrationTool);
  const firstAdminIndex = tools.findIndex(isAdministrationTool);
  expect(customerTools.length).toBeGreaterThan(0);
  expect(adminTools.length).toBeGreaterThan(0);
  expect(firstAdminIndex).toBe(customerTools.length);
  expect(tools.slice(firstAdminIndex).every(isAdministrationTool)).toBe(true);

  const read = tools.find((tool) => tool.name === listSessionsTool);
  const revoke = tools.find((tool) => tool.name === revokeSessionTool);
  const workflow = tools.find((tool) => tool.name === staffWorkflowTool);
  expect(read?.annotations).toMatchObject({
    readOnlyHint: true,
    destructiveHint: false,
  });
  expect(revoke?.annotations).toMatchObject({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
  });
  expect(workflow?.annotations).toMatchObject({
    readOnlyHint: true,
  });
};

const assertNoAdminToolsListed = (tools: readonly Tool[]) => {
  expect(tools.length).toBeGreaterThan(0);
  expect(tools.some(isAdministrationTool)).toBe(false);
};

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Installed administrator assistant tools on two previews",
  () => {
    test("enforces host-scoped admin discovery, read-only preview, provenance, customer/review refusal, and live grant removal", async () => {
      await withInstalledCustomers(
        bookingBackend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstCustomer,
          firstBystander,
          secondCustomer,
          mcpAgents,
          withFrontend,
        }) => {
          const { loadInstalledPage } = await import(
            "./preview-checkout-page.test-utils"
          );
          const { default: ConsentPage } = await import(
            "@/app/[locale]/(site)/(minimal-header)/auth/consent/page"
          );
          const firstDb = firstSuite.database.db;
          const secondDb = secondSuite.database.db;

          const readAccountEmail = (
            db: typeof firstDb,
            accountId: typeof firstCustomer.accountId
          ) =>
            db
              .select({ email: authUser.email })
              .from(authUser)
              .where(eq(authUser.id, accountId))
              .pipe(
                Effect.map(([row]) => {
                  if (!row) throw new Error("Missing synthetic account");
                  return row.email;
                })
              );

          const readCliSessions = (db: typeof firstDb) =>
            db
              .select({
                id: cliSessions.id,
                approvedByAccountId: cliSessions.approvedByAccountId,
                clientName: cliSessions.clientName,
                revokedAt: cliSessions.revokedAt,
              })
              .from(cliSessions)
              .orderBy(asc(cliSessions.id));

          const readActions = (db: typeof firstDb) =>
            db
              .select({ id: administrationActions.id })
              .from(administrationActions);

          const readMutationLedger = (db: typeof firstDb) =>
            db
              .select({ requestId: cliMutationRequests.requestId })
              .from(cliMutationRequests);

          const readAssistantConnections = (db: typeof firstDb) =>
            db
              .select({
                approvedByAccountId:
                  administratorAssistantConnections.approvedByAccountId,
                approvedByAccountEmail:
                  administratorAssistantConnections.approvedByAccountEmail,
                oauthClientId: administratorAssistantConnections.oauthClientId,
                clientName: administratorAssistantConnections.clientName,
              })
              .from(administratorAssistantConnections)
              .orderBy(asc(administratorAssistantConnections.createdAt));

          const renderConsentCheck = (
            web: ReturnType<
              Parameters<Parameters<typeof withFrontend>[1]>[0]["routes"]["web"]
            >,
            consentPage: URL,
            expectedClientName: string,
            expectAdminSection: boolean
          ) =>
            loadInstalledPage(
              web,
              locale,
              async () => {
                const page = await ConsentPage({
                  searchParams: Promise.resolve(
                    getSearchParamsRecord(consentPage.searchParams)
                  ),
                });
                const html = renderToStaticMarkup(page);
                expect(html.includes(expectedClientName)).toBe(true);
                expect(html.includes(adminConsentMarker)).toBe(
                  expectAdminSection
                );
              },
              2
            );

          const firstAdminEmail = await Effect.runPromise(
            readAccountEmail(firstDb, firstCustomer.accountId)
          );
          const firstBystanderEmail = await Effect.runPromise(
            readAccountEmail(firstDb, firstBystander.accountId)
          );
          const secondAdminEmail = await Effect.runPromise(
            readAccountEmail(secondDb, secondCustomer.accountId)
          );

          const firstAdminSession = await Effect.runPromise(
            seedSyntheticCliSession(
              firstDb,
              firstCustomer.accountId,
              firstAdminEmail,
              "Preview One CLI"
            )
          );
          const bystanderSession = await Effect.runPromise(
            seedSyntheticCliSession(
              firstDb,
              firstBystander.accountId,
              firstBystanderEmail,
              "Preview One Bystander CLI"
            )
          );
          const secondAdminSession = await Effect.runPromise(
            seedSyntheticCliSession(
              secondDb,
              secondCustomer.accountId,
              secondAdminEmail,
              "Preview Two CLI"
            )
          );

          const initialFirstSessions = await Effect.runPromise(
            readCliSessions(firstDb)
          );
          const initialSecondSessions = await Effect.runPromise(
            readCliSessions(secondDb)
          );

          await Effect.runPromise(
            firstDb.insert(accountRoleGrants).values({
              accountId: firstCustomer.accountId,
              role: "administrator",
            })
          );
          await Effect.runPromise(
            secondDb.insert(accountRoleGrants).values({
              accountId: secondCustomer.accountId,
              role: "administrator",
            })
          );

          const firstAdminAgent = mcpAgents.register(
            "Preview One Admin Assistant"
          );
          const secondAdminAgent = mcpAgents.register(
            "Preview Two Admin Assistant"
          );

          await withFrontend(
            one,
            ({ routes: firstRoutes, origin: firstOrigin }) =>
              Effect.gen(function* () {
                const firstDiscovery = yield* Effect.promise(
                  firstRoutes.discovery
                );

                yield* checkCliList(
                  firstRoutes,
                  firstOrigin,
                  firstAdminSession,
                  200
                );
                yield* checkCliList(
                  firstRoutes,
                  firstOrigin,
                  bystanderSession,
                  401
                );
                yield* checkCliList(
                  firstRoutes,
                  firstOrigin,
                  secondAdminSession,
                  401
                );

                // Foreign preview session cannot read consents or authorize admin scopes.
                yield* expectForeignOAuthSessionRejected({
                  origin: firstOrigin,
                  discovery: firstDiscovery,
                  ownerAuth: firstCustomer.sameOriginAuth(firstRoutes.auth),
                  foreignAuth: secondCustomer.foreignAuth(
                    firstRoutes.auth,
                    firstOrigin
                  ),
                  agent: mcpAgents.register("Preview One Foreign Admin Probe"),
                  scope: adminRequestedScopes,
                });

                // Administrator browser cookie alone on /api/mcp grants neither admin nor customer tools.
                yield* expectBrowserCookieMcpRefusesAdmin({
                  origin: firstOrigin,
                  mcp: firstCustomer.browserMcp(firstRoutes.mcp),
                  adminToolName: listSessionsTool,
                  customerProbeTool: "list_my_reservations",
                  customerProbeScope: reservationReadScope,
                });

                // Ordinary customer (no administrator role) cannot obtain administration.
                const customerAgent = mcpAgents.register(
                  "Preview One Customer Assistant"
                );
                const customerAuth = firstBystander.sameOriginAuth(
                  firstRoutes.auth
                );
                const customerMcp = yield* authorizeAgentMcp({
                  origin: firstOrigin,
                  discovery: firstDiscovery,
                  routes: { auth: firstRoutes.auth, mcp: firstRoutes.mcp },
                  sessionAuth: customerAuth,
                  agent: customerAgent,
                  requestedScopes: adminRequestedScopes,
                  grantedScopes: [reservationReadScope],
                  probeTool: "list_my_reservations",
                  challengeScope: reservationReadScope,
                  onConsentPage: async (consentPage) => {
                    await Effect.runPromise(
                      renderConsentCheck(
                        firstBystander.web(firstRoutes),
                        consentPage,
                        customerAgent.document.client_name,
                        false
                      )
                    );
                    await Effect.runPromise(
                      expectConsentRefused({
                        origin: firstOrigin,
                        sessionAuth: customerAuth,
                        agent: customerAgent,
                        consentPage,
                        scope: adminRequestedScopes.join(" "),
                        expectedStatus: 403,
                        expectedError: "access_denied",
                      })
                    );
                    await Effect.runPromise(
                      expectConsentRefused({
                        origin: firstOrigin,
                        sessionAuth: customerAuth,
                        agent: customerAgent,
                        consentPage,
                        expectedStatus: 400,
                        expectedError: "invalid_request",
                      })
                    );
                  },
                });
                yield* customerMcp.withClient(async (mcpClient, signal) => {
                  const { tools } = await mcpClient.listTools({}, { signal });
                  assertNoAdminToolsListed(tools);
                });
                yield* customerMcp.expectUnknownTool(listSessionsTool, {});
                yield* customerMcp.expectUnknownTool(revokeSessionTool, {
                  sessionId: firstAdminSession.id,
                });
                yield* customerMcp.expectToolChallenge("start_reservation", {
                  status: 403,
                  error: "insufficient_scope",
                  scope: "reservations:create",
                });
                yield* customerMcp.disconnect();

                // Review account cannot obtain administration even with a stale administrator grant row.
                yield* firstDb
                  .insert(customerAccounts)
                  .values({ id: firstBystander.accountId, review: true })
                  .onConflictDoUpdate({
                    target: customerAccounts.id,
                    set: { review: true },
                  });
                yield* firstDb.insert(accountRoleGrants).values({
                  accountId: firstBystander.accountId,
                  role: "administrator",
                });
                const reviewAgent = mcpAgents.register(
                  "Preview One Review Assistant"
                );
                const reviewMcp = yield* authorizeAgentMcp({
                  origin: firstOrigin,
                  discovery: firstDiscovery,
                  routes: { auth: firstRoutes.auth, mcp: firstRoutes.mcp },
                  sessionAuth: customerAuth,
                  agent: reviewAgent,
                  requestedScopes: adminRequestedScopes,
                  grantedScopes: [reservationReadScope],
                  probeTool: "list_my_reservations",
                  challengeScope: reservationReadScope,
                  onConsentPage: async (consentPage) => {
                    await Effect.runPromise(
                      renderConsentCheck(
                        firstBystander.web(firstRoutes),
                        consentPage,
                        reviewAgent.document.client_name,
                        false
                      )
                    );
                    await Effect.runPromise(
                      expectConsentRefused({
                        origin: firstOrigin,
                        sessionAuth: customerAuth,
                        agent: reviewAgent,
                        consentPage,
                        scope: adminRequestedScopes.join(" "),
                        expectedStatus: 403,
                        expectedError: "access_denied",
                      })
                    );
                  },
                });
                yield* reviewMcp.withClient(async (mcpClient, signal) => {
                  const { tools } = await mcpClient.listTools({}, { signal });
                  assertNoAdminToolsListed(tools);
                });
                yield* reviewMcp.expectUnknownTool(listSessionsTool, {});
                yield* reviewMcp.disconnect();

                expect(yield* readAssistantConnections(firstDb)).toEqual([]);
                expect(yield* readActions(firstDb)).toEqual([]);

                // Authorize preview 1 administrator with reservations:read + administration;
                // include a bystander browser cookie on /api/mcp to prove cookies do not affect identity.
                const firstAdminMcp = yield* authorizeAgentMcp({
                  origin: firstOrigin,
                  discovery: firstDiscovery,
                  routes: {
                    auth: firstRoutes.auth,
                    mcp: firstBystander.browserMcp(firstRoutes.mcp),
                  },
                  sessionAuth: firstCustomer.sameOriginAuth(firstRoutes.auth),
                  agent: firstAdminAgent,
                  requestedScopes: adminRequestedScopes,
                  probeTool: "list_my_reservations",
                  challengeScope: reservationReadScope,
                  onConsentPage: async (consentPage) => {
                    await Effect.runPromise(
                      renderConsentCheck(
                        firstCustomer.web(firstRoutes),
                        consentPage,
                        firstAdminAgent.document.client_name,
                        true
                      )
                    );
                  },
                });
                yield* firstAdminMcp.expectDisconnectRefused(customerAuth);

                // Catalog lists admin tools after customer tools; customer scope is not widened.
                yield* firstAdminMcp.withClient(async (mcpClient, signal) => {
                  const { tools } = await mcpClient.listTools({}, { signal });
                  assertAdminCatalogOrdering(tools);

                  const reservations = await mcpClient.callTool(
                    { name: "list_my_reservations", arguments: { locale } },
                    { signal }
                  );
                  assertToolCallSucceeded("list_my_reservations", reservations);
                  expect(
                    decodeReservationList(reservations.structuredContent)
                  ).toEqual({
                    current: [],
                    past: [],
                    unavailable: [],
                  });
                });
                yield* firstAdminMcp.expectToolChallenge("start_reservation", {
                  status: 403,
                  error: "insufficient_scope",
                  scope: "reservations:create",
                });
                yield* firstAdminMcp.expectToolChallenge("open_subscription", {
                  status: 403,
                  error: "insufficient_scope",
                  scope: customerPassesAgentScope,
                });

                // Listing tools alone writes no assistant provenance connection.
                expect(yield* readAssistantConnections(firstDb)).toEqual([]);

                // admin_list_sessions returns only preview 1's approving admin CLI session,
                // and admin_revoke_session without confirmation leaves the session active.
                yield* firstAdminMcp.withClient(async (mcpClient, signal) => {
                  const listed = await mcpClient.callTool(
                    { name: listSessionsTool, arguments: {} },
                    { signal }
                  );
                  assertToolCallSucceeded(listSessionsTool, listed);
                  const sessions = decodeListSessions(listed.structuredContent);
                  expect(sessions.items).toHaveLength(1);
                  expect(sessions.items[0]).toMatchObject({
                    id: firstAdminSession.id,
                    approvedByEmail: firstAdminEmail,
                    clientName: "Preview One CLI",
                    revokedAt: null,
                  });

                  const previewReply = await mcpClient.callTool(
                    {
                      name: revokeSessionTool,
                      arguments: { sessionId: firstAdminSession.id },
                    },
                    { signal }
                  );
                  assertToolCallSucceeded(revokeSessionTool, previewReply);
                  const reply = previewReply.structuredContent;
                  expect(
                    Predicate.hasProperty(reply, "input") &&
                      Predicate.hasProperty(reply.input, "confirm")
                  ).toBe(false);
                  const preview = decodeRevokePreview(reply);
                  expect(preview.outcome).toBe("confirmation-required");
                  expect(preview.operation).toBe(revokeSessionTool);
                  expect(preview.input).toEqual({
                    sessionId: firstAdminSession.id,
                  });
                  expect(preview.current[revokePreviewRead].items).toEqual(
                    sessions.items
                  );
                });

                // Only the first preview records the connection. The CLI grants and actions stay unchanged.
                expect(yield* readAssistantConnections(firstDb)).toEqual([
                  {
                    approvedByAccountId: firstCustomer.accountId,
                    approvedByAccountEmail: firstAdminEmail,
                    oauthClientId: firstAdminAgent.clientId,
                    clientName: firstAdminAgent.document.client_name,
                  },
                ]);
                expect(yield* readAssistantConnections(secondDb)).toEqual([]);
                expect(yield* readCliSessions(firstDb)).toEqual(
                  initialFirstSessions
                );
                expect(yield* readCliSessions(secondDb)).toEqual(
                  initialSecondSessions
                );
                expect(yield* readActions(firstDb)).toEqual([]);
                expect(yield* readActions(secondDb)).toEqual([]);
                expect(yield* readMutationLedger(firstDb)).toEqual([]);
                expect(yield* readMutationLedger(secondDb)).toEqual([]);

                // Exercise preview 2 in parallel/nested isolation, then revoke preview 1's grant
                // and prove preview 1 loses admin access while preview 2 stays authorized.
                yield* Effect.promise(() =>
                  withFrontend(
                    two,
                    ({ routes: secondRoutes, origin: secondOrigin }) =>
                      Effect.gen(function* () {
                        expect(secondOrigin).not.toBe(firstOrigin);
                        const secondDiscovery = yield* Effect.promise(
                          secondRoutes.discovery
                        );

                        yield* checkCliList(
                          secondRoutes,
                          secondOrigin,
                          firstAdminSession,
                          401
                        );
                        yield* checkCliList(
                          secondRoutes,
                          secondOrigin,
                          secondAdminSession,
                          200
                        );

                        // Preview 1 admin token is rejected on preview 2.
                        yield* firstAdminMcp.expectForeignMcpRejected(
                          secondOrigin,
                          secondRoutes.mcp,
                          listSessionsTool
                        );

                        const secondAdminMcp = yield* authorizeAgentMcp({
                          origin: secondOrigin,
                          discovery: secondDiscovery,
                          routes: {
                            auth: secondRoutes.auth,
                            mcp: secondRoutes.mcp,
                          },
                          sessionAuth: secondCustomer.sameOriginAuth(
                            secondRoutes.auth
                          ),
                          agent: secondAdminAgent,
                          requestedScopes: adminRequestedScopes,
                          probeTool: "list_my_reservations",
                          challengeScope: reservationReadScope,
                          onConsentPage: async (consentPage) => {
                            await Effect.runPromise(
                              renderConsentCheck(
                                secondCustomer.web(secondRoutes),
                                consentPage,
                                secondAdminAgent.document.client_name,
                                true
                              )
                            );
                          },
                        });

                        // Preview 2 admin token is rejected on preview 1.
                        yield* secondAdminMcp.expectForeignMcpRejected(
                          firstOrigin,
                          firstRoutes.mcp,
                          listSessionsTool
                        );

                        // Preview 2 assistant sees only preview 2's local session and provenance.
                        yield* secondAdminMcp.withClient(
                          async (mcpClient, signal) => {
                            const { tools } = await mcpClient.listTools(
                              {},
                              { signal }
                            );
                            assertAdminCatalogOrdering(tools);

                            const listed = await mcpClient.callTool(
                              { name: listSessionsTool, arguments: {} },
                              { signal }
                            );
                            assertToolCallSucceeded(listSessionsTool, listed);
                            const sessions = decodeListSessions(
                              listed.structuredContent
                            );
                            expect(sessions.items).toHaveLength(1);
                            expect(sessions.items[0]).toMatchObject({
                              id: secondAdminSession.id,
                              approvedByEmail: secondAdminEmail,
                              clientName: "Preview Two CLI",
                              revokedAt: null,
                            });
                          }
                        );
                        expect(
                          yield* readAssistantConnections(secondDb)
                        ).toEqual([
                          {
                            approvedByAccountId: secondCustomer.accountId,
                            approvedByAccountEmail: secondAdminEmail,
                            oauthClientId: secondAdminAgent.clientId,
                            clientName: secondAdminAgent.document.client_name,
                          },
                        ]);

                        // Remove administrator grant on preview 1 only.
                        const removed = yield* firstDb
                          .delete(accountRoleGrants)
                          .where(
                            eq(
                              accountRoleGrants.accountId,
                              firstCustomer.accountId
                            )
                          )
                          .returning({ role: accountRoleGrants.role });
                        expect(removed).toEqual([{ role: "administrator" }]);

                        yield* checkCliList(
                          firstRoutes,
                          firstOrigin,
                          firstAdminSession,
                          401
                        );
                        yield* checkCliList(
                          secondRoutes,
                          secondOrigin,
                          secondAdminSession,
                          200
                        );

                        // Preview 1's same authorized assistant loses admin discovery & execution
                        // immediately while retaining its customer reservations:read scope.
                        yield* firstAdminMcp.withClient(
                          async (mcpClient, signal) => {
                            const { tools } = await mcpClient.listTools(
                              {},
                              { signal }
                            );
                            assertNoAdminToolsListed(tools);

                            const reservations = await mcpClient.callTool(
                              {
                                name: "list_my_reservations",
                                arguments: { locale },
                              },
                              { signal }
                            );
                            assertToolCallSucceeded(
                              "list_my_reservations",
                              reservations
                            );
                            expect(
                              decodeReservationList(
                                reservations.structuredContent
                              )
                            ).toEqual({
                              current: [],
                              past: [],
                              unavailable: [],
                            });
                          }
                        );
                        yield* firstAdminMcp.expectUnknownTool(
                          listSessionsTool,
                          {}
                        );
                        yield* firstAdminMcp.expectUnknownTool(
                          revokeSessionTool,
                          { sessionId: firstAdminSession.id }
                        );

                        // Preview 2's authorized assistant stays authorized after preview 1's grant removal.
                        yield* secondAdminMcp.withClient(
                          async (mcpClient, signal) => {
                            const { tools } = await mcpClient.listTools(
                              {},
                              { signal }
                            );
                            assertAdminCatalogOrdering(tools);

                            const previewReply = await mcpClient.callTool(
                              {
                                name: revokeSessionTool,
                                arguments: { sessionId: secondAdminSession.id },
                              },
                              { signal }
                            );
                            assertToolCallSucceeded(
                              revokeSessionTool,
                              previewReply
                            );
                            const reply = previewReply.structuredContent;
                            expect(
                              Predicate.hasProperty(reply, "input") &&
                                Predicate.hasProperty(reply.input, "confirm")
                            ).toBe(false);
                            const preview = decodeRevokePreview(reply);
                            expect(preview.outcome).toBe(
                              "confirmation-required"
                            );
                            expect(preview.input).toEqual({
                              sessionId: secondAdminSession.id,
                            });
                            expect(
                              preview.current[revokePreviewRead].items
                            ).toHaveLength(1);
                            expect(
                              preview.current[revokePreviewRead].items[0]
                            ).toMatchObject({
                              id: secondAdminSession.id,
                              clientName: "Preview Two CLI",
                              revokedAt: null,
                            });
                          }
                        );

                        yield* secondAdminMcp.disconnect();
                      })
                  )
                );

                yield* firstAdminMcp.disconnect();

                // Final state check: session ownership and revocations stayed unchanged,
                // and provenance rows stayed isolated on their own hosts.
                expect(yield* readCliSessions(firstDb)).toEqual(
                  initialFirstSessions
                );
                expect(yield* readCliSessions(secondDb)).toEqual(
                  initialSecondSessions
                );
                expect(yield* readActions(firstDb)).toEqual([]);
                expect(yield* readActions(secondDb)).toEqual([]);
                expect(yield* readMutationLedger(firstDb)).toEqual([]);
                expect(yield* readMutationLedger(secondDb)).toEqual([]);
                expect(yield* readAssistantConnections(firstDb)).toEqual([
                  {
                    approvedByAccountId: firstCustomer.accountId,
                    approvedByAccountEmail: firstAdminEmail,
                    oauthClientId: firstAdminAgent.clientId,
                    clientName: firstAdminAgent.document.client_name,
                  },
                ]);
                expect(yield* readAssistantConnections(secondDb)).toEqual([
                  {
                    approvedByAccountId: secondCustomer.accountId,
                    approvedByAccountEmail: secondAdminEmail,
                    oauthClientId: secondAdminAgent.clientId,
                    clientName: secondAdminAgent.document.client_name,
                  },
                ]);
              })
          );
        }
      );
    }, 120_000);
  }
);
