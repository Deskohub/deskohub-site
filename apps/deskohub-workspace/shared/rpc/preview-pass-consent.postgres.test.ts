import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import * as bookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { customerPassesAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import {
  getEntryPackPayPath,
  getPassPurchaseStatusPath,
} from "@deskohub/workspace-domain/features/passes/pass-checkout";
import { Effect } from "effect";
import { orders, passPurchases, paymentAttempts } from "@/db/schema";
import { settlePreviewPayment } from "./preview-booking.postgres.test-utils";
import { expectForeignOAuthSessionRejected } from "./preview-customer-authorization.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";
import {
  previewEntryPack as product,
  websitePassCheckout,
} from "./preview-pass-checkout.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Installed assistant pass consent and handoff on two previews",
  () => {
    test(
      "grants minimal pass scope through consent, hands off purchase to the owner's website without automatic payment, and isolates previews and sessions",
      () =>
        withInstalledCustomers(
          bookingBackend,
          async ({
            one,
            two,
            firstCustomer,
            firstBystander,
            secondCustomer,
            firstBookingContact,
            firstSuite,
            secondSuite,
            mcpAgents,
            run,
            withFrontend,
            countToolCalls,
          }) => {
            const locale = "en-US";

            const purchaseRequestId = crypto.randomUUID();
            const firstDb = firstSuite.database.db;
            const secondDb = secondSuite.database.db;
            const readOrders = (db: typeof firstDb) =>
              db.select({ id: orders.id }).from(orders);
            const readPurchases = (db: typeof firstDb) =>
              db
                .select({
                  id: passPurchases.id,
                  buyerAccountId: passPurchases.buyerAccountId,
                  holderAccountId: passPurchases.holderAccountId,
                  status: passPurchases.status,
                })
                .from(passPurchases);
            const readAttempts = (db: typeof firstDb) =>
              db
                .select({
                  id: paymentAttempts.orderId,
                  provider: paymentAttempts.provider,
                  state: paymentAttempts.state,
                })
                .from(paymentAttempts);

            await withFrontend(
              one,
              ({ routes: firstRoutes, origin: firstOrigin }) =>
                Effect.gen(function* () {
                  const firstDiscovery = yield* Effect.promise(
                    firstRoutes.discovery
                  );

                  // A session from the sibling preview cannot read consents,
                  // start authorization, or submit consent on this preview.
                  yield* expectForeignOAuthSessionRejected({
                    origin: firstOrigin,
                    discovery: firstDiscovery,
                    ownerAuth: firstCustomer.sameOriginAuth(firstRoutes.auth),
                    foreignAuth: secondCustomer.foreignAuth(
                      firstRoutes.auth,
                      firstOrigin
                    ),
                    agent: mcpAgents.register(
                      "Synthetic Preview Foreign Session Probe"
                    ),
                    scope: customerPassesAgentScope,
                  });

                  // A read-only reservation grant cannot read or start passes.
                  const readOnlyMcp = yield* firstCustomer.connectReadOnlyMcp(
                    firstOrigin,
                    { auth: firstRoutes.auth, mcp: firstRoutes.mcp },
                    firstDiscovery,
                    mcpAgents.register("Synthetic Preview Reservation Reader")
                  );
                  yield* readOnlyMcp.expectPassToolsRefused();
                  yield* readOnlyMcp.disconnect();
                  expect(yield* readOrders(firstDb)).toEqual([]);
                  expect(yield* readPurchases(firstDb)).toEqual([]);
                  expect(yield* readAttempts(firstDb)).toEqual([]);

                  // Connect the owner's pass assistant through explicit consent
                  // (omitted-scope check, denial, then minimal passes:manage grant)
                  // even when a bystander's browser cookie is present on /api/mcp.
                  const ownerPassMcp = yield* firstCustomer.connectPassMcp(
                    firstOrigin,
                    {
                      auth: firstRoutes.auth,
                      mcp: firstBystander.browserMcp(firstRoutes.mcp),
                    },
                    firstDiscovery,
                    mcpAgents.register("Synthetic Preview Owner Pass Agent")
                  );
                  yield* ownerPassMcp.expectCatalog();
                  yield* ownerPassMcp.expectReservationToolsRefused();
                  yield* ownerPassMcp.expectDisconnectRefused(
                    firstBystander.sameOriginAuth(firstRoutes.auth)
                  );

                  const beforePassCalls = countToolCalls();
                  expect(yield* ownerPassMcp.listPasses(locale)).toEqual({
                    passes: [],
                  });
                  const buyPackHandoff = yield* ownerPassMcp.openPassAction(
                    "passes.buyPack",
                    locale
                  );
                  expect(buyPackHandoff).toMatchObject({
                    status: "customer_action_required",
                    customer_url: `${firstOrigin}/${locale}/passes/entry-pack`,
                  });
                  expect(
                    buyPackHandoff.instruction.trim().length
                  ).toBeGreaterThan(0);
                  const payActionHandoff = yield* ownerPassMcp.openPassAction(
                    "passes.pay",
                    locale
                  );
                  expect(payActionHandoff).toMatchObject({
                    status: "customer_action_required",
                    customer_url: `${firstOrigin}/${locale}/account/passes`,
                  });
                  const subscriptionHandoff =
                    yield* ownerPassMcp.openSubscription("status", locale);
                  expect(subscriptionHandoff).toMatchObject({
                    status: "customer_action_required",
                    customer_url: `${firstOrigin}/${locale}/account/passes`,
                    renewals: [],
                  });
                  expect(countToolCalls() - beforePassCalls).toBe(4);
                  expect(yield* readOrders(firstDb)).toEqual([]);
                  expect(yield* readPurchases(firstDb)).toEqual([]);
                  expect(yield* readAttempts(firstDb)).toEqual([]);

                  // Start an entry-pack purchase through OAuth MCP: must hand off
                  // a pay_url on this preview for the owner without starting payment.
                  const request = {
                    locale,
                    purchaseRequestId,
                    product,
                  } as const;
                  const started =
                    yield* ownerPassMcp.startPassPurchase(request);
                  if (!("pay_url" in started)) {
                    throw new Error("Expected pay_url handoff before payment");
                  }
                  const persisted = yield* readPurchases(firstDb);
                  expect(persisted).toHaveLength(1);
                  const [draft] = persisted;
                  if (!draft) throw new Error("Missing pass purchase draft");
                  expect(draft).toMatchObject({
                    buyerAccountId: firstCustomer.accountId,
                    holderAccountId: firstCustomer.accountId,
                    status: "pending_payment",
                  });
                  const orderId = draft.id;
                  expect(started.pay_url).toBe(
                    new URL(getEntryPackPayPath(locale, orderId), firstOrigin)
                      .href
                  );
                  expect(yield* readOrders(firstDb)).toEqual([{ id: orderId }]);
                  expect(yield* readAttempts(firstDb)).toEqual([]);
                  expect(yield* ownerPassMcp.listPasses(locale)).toEqual({
                    passes: [],
                  });

                  // Retrying with the same request ID is idempotent and still creates
                  // no automatic payment attempt.
                  expect(
                    yield* ownerPassMcp.startPassPurchase(request)
                  ).toEqual(started);
                  expect(yield* readPurchases(firstDb)).toEqual(persisted);
                  expect(yield* readAttempts(firstDb)).toEqual([]);

                  // Another signed-in customer on the same preview cannot see,
                  // hijack, or pay for the owner's handed-off purchase.
                  const bystanderPassMcp = yield* firstBystander.connectPassMcp(
                    firstOrigin,
                    { auth: firstRoutes.auth, mcp: firstRoutes.mcp },
                    firstDiscovery,
                    mcpAgents.register("Synthetic Preview Bystander Pass Agent")
                  );
                  expect(yield* bystanderPassMcp.listPasses(locale)).toEqual({
                    passes: [],
                  });
                  const bystanderStarted =
                    yield* bystanderPassMcp.startPassPurchase(request);
                  if (!("pay_url" in bystanderStarted)) {
                    throw new Error(
                      "Expected details handoff URL for bystander"
                    );
                  }
                  const bystanderPayUrl = new URL(bystanderStarted.pay_url);
                  expect(bystanderPayUrl.origin).toBe(firstOrigin);
                  expect(bystanderPayUrl.pathname).toBe("/passes/entry-pack");
                  expect(bystanderPayUrl.searchParams.get("step")).toBe(
                    "details"
                  );
                  expect(
                    bystanderPayUrl.searchParams.get("handoff")
                  ).toBeTruthy();
                  expect(yield* readPurchases(firstDb)).toEqual(persisted);
                  expect(yield* readAttempts(firstDb)).toEqual([]);

                  const bystanderApp = firstBystander.app(
                    firstRoutes.app,
                    firstOrigin
                  );
                  expect(
                    yield* bystanderApp
                      .passStatus("native", orderId)
                      .pipe(Effect.flip)
                  ).toMatchObject({ _tag: "CustomerPassNotFound" });

                  // Browser checkout requires explicit customer consent before
                  // any payment attempt starts.
                  const ownerWeb = firstCustomer.web(firstRoutes);
                  const bystanderWeb = firstBystander.web(firstRoutes);
                  const checkout = yield* websitePassCheckout(
                    ownerWeb,
                    { locale, orderId, buyerEmail: firstBookingContact.email },
                    product
                  );
                  const quote = yield* checkout.begin;
                  const payWeb = (
                    browser: typeof ownerWeb,
                    accepted: boolean
                  ) => checkout.pay(browser, quote.price.fingerprint, accepted);

                  // Bystander browser session cannot pay for the owner's order.
                  expect(yield* payWeb(bystanderWeb, true)).toMatchObject({
                    status: "purchase_error",
                  });
                  expect(yield* readAttempts(firstDb)).toEqual([]);

                  // Owner declining terms/consent on the website creates no payment.
                  expect(yield* payWeb(ownerWeb, false)).toMatchObject({
                    status: "purchase_error",
                    reason: "consent-required",
                  });
                  expect(yield* readAttempts(firstDb)).toEqual([]);

                  // Owner accepting consent on the website starts hosted payment.
                  const payment = yield* payWeb(ownerWeb, true);
                  if (payment.status !== "hosted") {
                    throw new Error(
                      `Expected hosted pass payment: ${payment.status}`
                    );
                  }
                  expect(yield* readAttempts(firstDb)).toEqual([
                    { id: orderId, provider: "mock", state: "pending" },
                  ]);

                  // Once payment has started, repeating start_pass_purchase hands off
                  // the status_url on the same website instead of pay_url.
                  const statusHandoff = {
                    status_url: new URL(
                      getPassPurchaseStatusPath(locale, orderId),
                      firstOrigin
                    ).href,
                  };
                  expect(
                    yield* ownerPassMcp.startPassPurchase(request)
                  ).toEqual(statusHandoff);

                  // Complete payment through the hosted mock checkout & webhook.
                  const expectedDestination = `${firstOrigin}/${locale}/reservation/status/${orderId}`;
                  expect(payment.statusUrl).toBe(
                    `/${locale}/reservation/status/${orderId}`
                  );
                  const { replay } = yield* settlePreviewPayment({
                    booking: {
                      deploymentOrigin: firstOrigin,
                      locale,
                      routes: firstRoutes,
                    },
                    orderId,
                    redirectUrl: payment.redirectUrl,
                    expectedDestination,
                    decision: "approved",
                    eventId: `installed-pass-consent-${run}`,
                  });
                  yield* replay;

                  expect(yield* readAttempts(firstDb)).toEqual([
                    { id: orderId, provider: "mock", state: "paid" },
                  ]);
                  expect(yield* checkout.status).toMatchObject({
                    status: "paid",
                  });

                  // Owner's OAuth pass assistant now reads the active entry pack;
                  // the bystander still sees none.
                  const listedAfterPayment =
                    yield* ownerPassMcp.listPasses(locale);
                  expect(listedAfterPayment.passes).toHaveLength(1);
                  expect(listedAfterPayment.passes[0]).toMatchObject({
                    pass_id: orderId,
                    kind: "entry-pack",
                    tier: "open-space",
                    entries_left: 5,
                    status: "active",
                  });
                  expect(yield* bystanderPassMcp.listPasses(locale)).toEqual({
                    passes: [],
                  });

                  // The same buyer and request ID on a different OAuth client
                  // start a separate order. Revocation affects only that client.
                  const otherClient = yield* firstCustomer.connectPassMcp(
                    firstOrigin,
                    { auth: firstRoutes.auth, mcp: firstRoutes.mcp },
                    firstDiscovery,
                    mcpAgents.register(
                      "Synthetic Preview Second Pass Assistant"
                    )
                  );
                  const otherHandoff =
                    yield* otherClient.startPassPurchase(request);
                  const drafts = (yield* readPurchases(firstDb)).filter(
                    (purchase) => purchase.id !== orderId
                  );
                  expect(drafts).toEqual([
                    expect.objectContaining({
                      buyerAccountId: firstCustomer.accountId,
                      holderAccountId: firstCustomer.accountId,
                      status: "pending_payment",
                    }),
                  ]);
                  const [other] = drafts;
                  if (!other)
                    throw new Error("Missing second assistant's order");
                  expect(otherHandoff).toEqual({
                    pay_url: new URL(
                      getEntryPackPayPath(locale, other.id),
                      firstOrigin
                    ).href,
                  });
                  yield* otherClient.disconnect();
                  expect(
                    yield* ownerPassMcp.startPassPurchase(request)
                  ).toEqual(statusHandoff);
                  expect(yield* readAttempts(firstDb)).toEqual([
                    { id: orderId, provider: "mock", state: "paid" },
                  ]);

                  // Verify cross-preview token and session rejection plus release
                  // isolation against the sibling preview (cowork_passes off).
                  yield* Effect.promise(() =>
                    withFrontend(
                      two,
                      ({ routes: secondRoutes, origin: secondOrigin }) =>
                        Effect.gen(function* () {
                          expect(secondOrigin).not.toBe(firstOrigin);
                          const secondDiscovery = yield* Effect.promise(
                            secondRoutes.discovery
                          );

                          // Token issued by preview 1 is rejected on preview 2.
                          yield* ownerPassMcp.expectForeignMcpRejected(
                            secondOrigin,
                            secondRoutes.mcp,
                            "open_subscription"
                          );
                          yield* ownerPassMcp.expectForeignMcpRejected(
                            secondOrigin,
                            secondRoutes.mcp,
                            "list_passes"
                          );

                          // Session from preview 1 is rejected on preview 2 OAuth.
                          yield* expectForeignOAuthSessionRejected({
                            origin: secondOrigin,
                            discovery: secondDiscovery,
                            ownerAuth: secondCustomer.sameOriginAuth(
                              secondRoutes.auth
                            ),
                            foreignAuth: firstCustomer.foreignAuth(
                              secondRoutes.auth,
                              secondOrigin
                            ),
                            agent: mcpAgents.register(
                              "Synthetic Preview Reverse Foreign Session Probe"
                            ),
                            scope: customerPassesAgentScope,
                          });

                          // On preview 2 (cowork_passes disabled), pass purchase/list
                          // tools stay absent from the catalog and fail cleanly while
                          // existing-contract subscription status stays scoped to preview 2.
                          const siblingPassMcp =
                            yield* secondCustomer.connectPassMcp(
                              secondOrigin,
                              {
                                auth: secondRoutes.auth,
                                mcp: secondRoutes.mcp,
                              },
                              secondDiscovery,
                              mcpAgents.register(
                                "Synthetic Preview Sibling Pass Agent"
                              ),
                              { passesEnabled: false }
                            );
                          yield* siblingPassMcp.expectCatalog();
                          yield* siblingPassMcp.expectReservationToolsRefused();
                          expect(
                            yield* siblingPassMcp.openSubscription(
                              "status",
                              locale
                            )
                          ).toMatchObject({
                            status: "customer_action_required",
                            customer_url: `${secondOrigin}/${locale}/account/passes`,
                            renewals: [],
                          });
                          yield* siblingPassMcp.expectToolRefused(
                            "open_subscription",
                            { operation: "start", locale },
                            "passes_unavailable"
                          );
                          yield* siblingPassMcp.expectUnknownTool(
                            "list_passes",
                            { locale }
                          );
                          yield* siblingPassMcp.expectUnknownTool(
                            "start_pass_purchase",
                            {
                              locale,
                              purchase_request_id: crypto.randomUUID(),
                              product,
                            }
                          );

                          // Token issued by preview 2 is rejected on preview 1.
                          yield* siblingPassMcp.expectForeignMcpRejected(
                            firstOrigin,
                            firstRoutes.mcp,
                            "list_passes"
                          );
                          yield* siblingPassMcp.expectForeignMcpRejected(
                            firstOrigin,
                            firstRoutes.mcp,
                            "start_pass_purchase"
                          );

                          yield* siblingPassMcp.disconnect();
                          expect(yield* readOrders(secondDb)).toEqual([]);
                          expect(yield* readPurchases(secondDb)).toEqual([]);
                          expect(yield* readAttempts(secondDb)).toEqual([]);
                        })
                    )
                  );

                  // Revoking consent immediately revokes the assistants' tokens.
                  yield* ownerPassMcp.disconnect();
                  yield* bystanderPassMcp.disconnect();
                })
            );

            expect(await Effect.runPromise(readOrders(secondDb))).toEqual([]);
            expect(await Effect.runPromise(readPurchases(secondDb))).toEqual(
              []
            );
            expect(await Effect.runPromise(readAttempts(secondDb))).toEqual([]);
          },
          { first: { cowork_passes: true }, website: { cowork_passes: true } }
        ),
      120_000
    );
  }
);
