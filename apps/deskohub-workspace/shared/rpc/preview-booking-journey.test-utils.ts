import { expect } from "bun:test";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type * as BookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { backendRevisionHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  CustomerRequestRejected,
  CustomerSessionRequired,
} from "@deskohub/workspace-customer-api";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { toAgentToolMoney } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import {
  AccountAccessRefused,
  CampaignUnsubscribeRejected,
  CampaignUnsubscribeToken,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { seedCampaignSend } from "@/features/email-campaigns/backend/email-campaigns.test-utils";
import { insertContractWithdrawal } from "@/shared/testing/contract-withdrawal-row.test-utils";
import type { WorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  expectAppReservations,
  expectHiddenCheckout,
  type PreviewOpenSpaceBookingResult,
  previewBookingFutureDate,
  previewCheckoutStatus,
  readAppOpenSpaceCatalog,
  runPreviewOpenSpaceBooking,
} from "./preview-booking.postgres.test-utils";
import {
  fulfillPaidBooking,
  type InstalledCallback,
  verifyPaidBookingState,
  verifySiblingUntouched,
} from "./preview-booking-delivery.test-utils";
import {
  deploymentOriginOf,
  preferences,
  type SignedInPreviewCustomer,
  signedInPreviewCustomer,
} from "./preview-booking-host.test-utils";
import {
  checkEmptyInstalledInvoices,
  checkInstalledInvoiceAccess,
  type IssuedPreviewInvoice,
  type PreviewInvoiceMode,
  verifyCancelledInvoiceState,
} from "./preview-booking-invoice.test-utils";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";
import { appAccount } from "./preview-frontend-application.test-utils";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import { previewCaller } from "./preview-frontend-startup.test-utils";
import { previewPublicDiscovery } from "./preview-public-discovery.test-utils";

export const exerciseInstalledBooking = async (
  platform: "web" | "native" | "pwa",
  firstDecision: "approved" | "declined",
  backend: typeof BookingBackend,
  options?: { readonly invoice?: PreviewInvoiceMode }
) =>
  withInstalledCustomers(
    backend,
    async ({
      pair,
      run,
      firstSuite,
      secondSuite,
      firstBinding,
      secondBinding,
      one,
      two,
      firstCustomer,
      secondCustomer,
      firstBystander,
      secondBystander,
      firstProviders,
      secondProviders,
      firstDotypos,
      secondDotypos,
      sharedCustomerId,
      bystanderCustomerId,
      firstSendId,
      secondSendId,
      firstBookingContact,
      firstBookingCustomerId,
      signer,
      mcpAgents,
      withFrontend,
      countToolCalls,
    }) => {
      const invoiceMode: PreviewInvoiceMode = options?.invoice ?? "none";
      const { readConsentWithdrawnAt, readUserLocalePreference } = backend;
      const firstCrossBuyer =
        invoiceMode === "requested"
          ? await signedInPreviewCustomer(backend.loginPreviewCustomer, {
              sandbox: pair.mock,
              options: pair.first.options,
              version: pair.firstVersion,
              database: firstSuite.database,
              localPart: `preview-app-invoice-cross-buyer-${run}`,
              linkedCustomer: bystanderCustomerId,
            })
          : undefined;
      type ExerciseReservations =
        | {
            readonly kind: "book-and-verify";
            readonly deploymentOrigin: string;
            readonly locale: SupportedLocale;
            readonly contact: {
              readonly name: string;
              readonly email: string;
              readonly phone: string;
            };
            readonly fulfill: (
              booking: PreviewOpenSpaceBookingResult,
              database: WorkspacePostgresSuiteDatabase,
              receiver: InstalledCallback
            ) => Promise<{ readonly invoice?: IssuedPreviewInvoice }>;
          }
        | {
            readonly kind: "expect-empty";
            readonly foreignOrderId: PreviewOpenSpaceBookingResult["orderId"];
            readonly expectedPrice: PreviewOpenSpaceBookingResult["expectedPrice"];
            readonly foreignInvoiceId?: InvoiceId;
          };

      // Both discovery calls and the actual checkout must use the same
      // Prague date even when the journey crosses midnight.
      const cache = await import(
        "@/app/api/internal/cache-invalidations/route"
      );
      const date = previewBookingFutureDate();
      const exercise = async (
        application: typeof one,
        sibling: typeof two,
        sendId: typeof firstSendId,
        database: WorkspacePostgresSuiteDatabase,
        customer: SignedInPreviewCustomer,
        bystander: SignedInPreviewCustomer,
        siblingCustomer: SignedInPreviewCustomer,
        locales: {
          readonly web: SupportedLocale;
          readonly native: SupportedLocale;
          readonly pwa: SupportedLocale;
          readonly rejected: SupportedLocale;
        },
        reservations: ExerciseReservations
      ) => {
        const ownOrigin = deploymentOriginOf(application);
        const siblingOrigin = deploymentOriginOf(sibling);
        expect(ownOrigin).not.toBe(siblingOrigin);
        const recipient = { sendId, dotyposCustomerId: sharedCustomerId };
        const own = await application.signUnsubscribeToken(recipient);
        // Sign exactly the recipient and send that exist here. A missing row
        // in this PR's database cannot explain the refusal.
        const foreign = await sibling.signUnsubscribeToken(recipient);
        const { sendId: operational } = await seedCampaignSend(database.db, {
          purpose: "operational",
          recipients: [
            { dotyposCustomerId: sharedCustomerId, status: "delivered" },
          ],
        });
        const serviceNotice = await application.signUnsubscribeToken({
          ...recipient,
          sendId: operational,
        });
        return withFrontend(application, ({ session, active, routes, world }) =>
          Effect.gen(function* () {
            const oauthDiscovery = yield* Effect.promise(routes.discovery);
            const before = countToolCalls();
            const quoted = yield* previewPublicDiscovery(
              session,
              ownOrigin
            ).exerciseTools(date, routes.mcp);
            expect(countToolCalls() - before).toBe(3);
            const unsubscribe = (value: string) =>
              session.withClient(previewCaller, (client) =>
                client.unsubscribeOneClick({
                  token: CampaignUnsubscribeToken.make(value),
                })
              );
            for (const token of [foreign, serviceNotice]) {
              expect(yield* unsubscribe(token).pipe(Effect.flip)).toEqual(
                new CampaignUnsubscribeRejected()
              );
            }
            expect(yield* unsubscribe(own)).toBe("withdrawn");
            expect(yield* unsubscribe(own)).toBe("unchanged");
            yield* Effect.promise(() =>
              routes.unsubscribe(foreign, application.expected.commitSha, false)
            );
            yield* Effect.promise(() =>
              routes.unsubscribe(own, application.expected.commitSha, true)
            );

            const ownPreferences = customer.preferences(session);
            const web = customer.web(routes);
            const ownApp = customer.app(routes.app, ownOrigin);
            const bystanderPreferences = bystander.preferences(session);
            const bystanderApp = bystander.app(routes.app, ownOrigin);
            const guestApp = appAccount(routes.app, ownOrigin);
            const readReservations = (actor: typeof customer, name: string) => {
              // In the recovery journey the browser is signed in to the
              // other account. Only the consenting customer's grant counts.
              const browser = actor === customer ? bystander : customer;
              const mcp =
                firstDecision === "declined"
                  ? browser.browserMcp(routes.mcp)
                  : routes.mcp;
              return actor.connectReadOnlyMcp(
                ownOrigin,
                { auth: routes.auth, mcp },
                oauthDiscovery,
                mcpAgents.register(name)
              );
            };
            const siblingApp = siblingCustomer.app(routes.app, ownOrigin);

            const expectAccountSession = (
              result: Effect.Success<ReturnType<typeof ownApp.recheckSession>>,
              accountId: CustomerAccountId,
              locale: SupportedLocale | null
            ) => {
              expect(result).toEqual({
                accountId,
                sessionUserId: accountId,
                locale,
              });
            };

            expect(yield* ownPreferences.read()).toBeNull();
            expectAccountSession(
              yield* ownApp.recheckSession("native"),
              customer.accountId,
              null
            );

            // Exercise the same transport as the locale switcher and
            // read the page preference after changes from both apps.
            expect(yield* Effect.promise(web.read)).toBeUndefined();
            yield* Effect.promise(() => web.save(locales.web));
            expect(yield* ownPreferences.read()).toBe(locales.web);

            // Repeating the selection through RPC must be idempotent.
            expect(yield* ownPreferences.save(locales.web)).toEqual({
              result: { status: "saved" },
              invalidated: [],
            });
            expect(yield* Effect.promise(web.read)).toBe(locales.web);
            expectAccountSession(
              yield* ownApp.recheckSession("pwa"),
              customer.accountId,
              locales.web
            );

            // Native customer API write (no Origin, client header), read back across surfaces.
            expect(
              yield* ownApp.updateLocale(locales.native, {
                contract: { kind: "native" },
              })
            ).toEqual({ locale: locales.native });
            expect(yield* Effect.promise(web.read)).toBe(locales.native);
            expectAccountSession(
              yield* ownApp.recheckSession("native"),
              customer.accountId,
              locales.native
            );

            // PWA customer API write (deployment Origin, client header), read back across surfaces.
            expect(
              yield* ownApp.updateLocale(locales.pwa, {
                contract: { kind: "pwa", origin: ownOrigin },
              })
            ).toEqual({ locale: locales.pwa });
            expect(yield* ownPreferences.read()).toBe(locales.pwa);
            expectAccountSession(
              yield* ownApp.recheckSession("pwa"),
              customer.accountId,
              locales.pwa
            );

            // Customer API rejects missing client header, cross-site metadata, and sibling PR origin.
            for (const rejectedOptions of [
              {
                contract: { kind: "native" },
                clientHeader: false,
              },
              {
                contract: { kind: "pwa", origin: ownOrigin },
                clientHeader: false,
              },
              {
                contract: { kind: "pwa", origin: ownOrigin },
                secFetchSite: "cross-site",
              },
              {
                contract: { kind: "pwa", origin: siblingOrigin },
              },
            ] as const) {
              expect(
                yield* ownApp
                  .updateLocale(locales.rejected, rejectedOptions)
                  .pipe(Effect.flip)
              ).toEqual(new CustomerRequestRejected());
            }

            // Neither a guest nor a customer signed into the other PR
            // can see or change this preference on web RPC, customer API, or auth session recheck.
            for (const other of [
              preferences(session),
              siblingCustomer.preferences(session),
            ]) {
              expect(yield* other.read()).toBeNull();
              expect(
                yield* other.save(locales.rejected).pipe(Effect.flip)
              ).toEqual(
                new AccountAccessRefused({ reason: "unauthenticated" })
              );
            }
            for (const otherApp of [guestApp, siblingApp]) {
              for (const contract of [
                { kind: "native" },
                { kind: "pwa", origin: ownOrigin },
              ] as const) {
                expect(
                  yield* otherApp
                    .updateLocale(locales.rejected, { contract })
                    .pipe(Effect.flip)
                ).toEqual(new CustomerSessionRequired());
                expect(
                  yield* otherApp.recheckSession(contract.kind)
                ).toBeNull();
              }
            }
            // Another verified account in the same PR database stays unchanged,
            // and the active customer keeps its last accepted locale.
            expect(yield* bystanderPreferences.read()).toBeNull();
            expect(
              yield* Effect.promise(bystander.web(routes).read)
            ).toBeUndefined();
            expect(
              yield* Effect.promise(siblingCustomer.web(routes).read)
            ).toBeUndefined();
            expectAccountSession(
              yield* bystanderApp.recheckSession("pwa"),
              bystander.accountId,
              null
            );
            expect(yield* Effect.promise(web.read)).toBe(locales.pwa);
            expectAccountSession(
              yield* ownApp.recheckSession("native"),
              customer.accountId,
              locales.pwa
            );

            const { loadInstalledPage, checkInstalledHistory } =
              yield* Effect.promise(
                () => import("./preview-checkout-page.test-utils")
              );
            const { isCustomerSignedIn } = yield* Effect.promise(
              () => import("@/features/account/server/customer-session.server")
            );
            const signedIn = (browser: typeof web, calls: 0 | 1 = 1) =>
              loadInstalledPage(
                browser,
                locales.web,
                isCustomerSignedIn,
                calls
              );
            // Requests alternate so a stale hint cannot authorize a different
            // visitor, or survive a change of preview.
            expect(yield* signedIn(web)).toBe(true);
            expect(yield* signedIn(siblingCustomer.web(routes))).toBe(false);
            expect(yield* signedIn(routes.web(""), 0)).toBe(false);
            expect(yield* signedIn(web)).toBe(true);
            const { loadCustomerAccountPage } = yield* Effect.promise(
              () => import("@/features/account/page-data.server")
            );
            const account = (browser: typeof web, calls: 0 | 1 = 1) =>
              loadInstalledPage(
                browser,
                locales.web,
                loadCustomerAccountPage,
                calls
              );
            const accountState = yield* account(web);
            expect(accountState.kind).toBe("linked");
            if (accountState.kind !== "linked")
              return yield* Effect.die("Not linked");
            expect(accountState.localePreference).toBe(locales.pwa);
            expect(accountState.history.kind).toBe("available");
            if (accountState.history.kind !== "available")
              return yield* Effect.die("No history");
            expect(accountState.history.groups).toEqual({
              current: [],
              past: [],
              unavailable: [],
            });
            expect(yield* account(siblingCustomer.web(routes))).toEqual({
              kind: "unauthenticated",
            });
            expect(yield* account(routes.web(""), 0)).toEqual({
              kind: "unauthenticated",
            });
            expect((yield* account(bystander.web(routes))).kind).toBe(
              "completion-required"
            );
            expect((yield* account(web)).kind).toBe("linked");

            const catalog = yield* readAppOpenSpaceCatalog({
              date,
              locale:
                reservations.kind === "book-and-verify"
                  ? reservations.locale
                  : "en-US",
              mcpQuoted: quoted,
              ownApp,
              signedOut: [guestApp, siblingApp],
            });

            if (reservations.kind === "expect-empty") {
              expect(world.expiry.calls).toEqual([]);
              expect(quoted).toEqual(
                toAgentToolMoney(reservations.expectedPrice)
              );
              catalog.checkPrice(reservations.expectedPrice);
              yield* expectHiddenCheckout(reservations.foreignOrderId, (use) =>
                customer.withClient(session, locales.pwa, use)
              );
              yield* expectAppReservations(reservations.foreignOrderId, {
                signedOut: [guestApp, siblingApp],
                empty: [ownApp, bystanderApp],
              });
              yield* checkEmptyInstalledInvoices({
                locale: "en-US",
                web,
                ownApp,
                ...(reservations.foreignInvoiceId && {
                  foreignInvoiceId: reservations.foreignInvoiceId,
                }),
              });
              const siblingMcp = yield* readReservations(
                customer,
                "Synthetic Preview Sibling Reader"
              );
              const beforeReads = countToolCalls();
              yield* siblingMcp.expectReservations({
                orderId: reservations.foreignOrderId,
                locale: "en-US",
              });
              expect(countToolCalls() - beforeReads).toBe(2);
              yield* siblingMcp.expectWriteToolRefused();
              expect(countToolCalls() - beforeReads).toBe(3);
              return undefined;
            }
            if (!application.tasks) {
              throw new Error("Expected preview task publication.");
            }
            const bookingResult = yield* runPreviewOpenSpaceBooking({
              routes,
              platform,
              firstDecision,
              invoice: invoiceMode,
              signedOutApps: [guestApp, siblingApp],
              withBystanderClient: (use) =>
                bystander.withClient(session, reservations.locale, use),
              withSiblingClient: (use) =>
                siblingCustomer.withClient(session, reservations.locale, use),
              ownApp,
              bystanderApp,
              date,
              session,
              expected: application.expected,
              deploymentOrigin: reservations.deploymentOrigin,
              locale: reservations.locale,
              runId: run,
              contact: reservations.contact,
              withCustomerClient: (use) =>
                customer.withClient(session, reservations.locale, use),
              advertisedPriceToken: catalog.advertisedPriceToken,
              tasks: application.tasks,
            });
            expect(bookingResult.declinedPaymentId !== undefined).toBe(
              firstDecision === "declined"
            );
            expect(quoted).toEqual(
              toAgentToolMoney(bookingResult.expectedPrice)
            );
            catalog.checkPrice(bookingResult.expectedPrice);
            const status = (phase: "paid_waiting_fulfillment" | "fulfilled") =>
              previewCheckoutStatus(
                bookingResult,
                (use) => customer.withClient(session, reservations.locale, use),
                phase
              );
            yield* status("paid_waiting_fulfillment");
            // The webhook replay and this refresh both encounter the
            // original task name. Neither queues a second delivery.
            expect(application.tasks.duplicates).toEqual([
              bookingResult.paidTaskName,
              bookingResult.paidTaskName,
            ]);
            expect(application.tasks.submitted).toHaveLength(0);
            const fulfilled = yield* Effect.promise(() =>
              reservations.fulfill(bookingResult, database, {
                signer,
                send: (request) =>
                  withPreviewFrontendSession(active, request, () =>
                    cache.POST(request)
                  ),
              })
            );
            expect(world.expiry.calls).toEqual([
              "tag:workspace-reservation-records",
            ]);
            const interval = yield* status("fulfilled");
            const afterPayment = yield* account(web);
            expect(afterPayment.kind).toBe("linked");
            if (
              afterPayment.kind !== "linked" ||
              afterPayment.history.kind !== "available"
            ) {
              return yield* Effect.die("Missing account history");
            }
            expect(afterPayment.history.groups.current).toHaveLength(1);
            const [current] = afterPayment.history.groups.current;
            expect(current?.workspaceReservationId).toBe(bookingResult.orderId);
            expect(current?.status).toBe("confirmed");
            expect(current?.settlement).toBe("paid");
            expect(current?.product).toMatchObject({
              kind: "cowork",
              tier: "open-space",
            });
            yield* checkInstalledHistory(
              afterPayment.history,
              reservations.locale,
              "confirmed",
              firstDecision === "approved"
            );
            expect(current?.todayAccess === undefined).toBe(true);
            expect(current?.withdrawal?.eligible).toBe(
              firstDecision === "approved" ? true : undefined
            );
            expect(current?.bookedSelection?.selection.family).toBe("cowork");
            expect((yield* account(bystander.web(routes))).kind).toBe(
              "completion-required"
            );
            expect((yield* account(siblingCustomer.web(routes))).kind).toBe(
              "unauthenticated"
            );
            // A successful response for another deployment must not supply
            // this page, or leave it signed out on the next correct request.
            const answer = world.provider.answer;
            world.provider.answer = async (request) => {
              const reply = await answer(request);
              if (request.method !== "POST") return reply;
              const headers = new Headers(reply.headers);
              headers.set(backendRevisionHeader, "0".repeat(40));
              return new Response(reply.body, {
                status: reply.status,
                headers,
              });
            };
            try {
              expect((yield* account(web)).kind).toBe("unavailable");
            } finally {
              world.provider.answer = answer;
            }
            expect((yield* account(web)).kind).toBe("linked");
            const { checkInstalledStatusPage } = yield* Effect.promise(
              () => import("./preview-checkout-page.test-utils")
            );
            if (firstDecision === "declined") {
              yield* checkInstalledStatusPage(
                web,
                reservations.locale,
                bookingResult.orderId,
                "fulfilled"
              );
            }
            yield* expectHiddenCheckout(bookingResult.orderId, (use) =>
              bystander.withClient(session, reservations.locale, use)
            );
            yield* expectAppReservations(bookingResult.orderId, {
              owner: {
                app: ownApp,
                locale: reservations.locale,
                price: bookingResult.expectedPrice,
                interval,
              },
              empty: [bystanderApp],
              signedOut: [guestApp, siblingApp],
            });
            const documents = yield* Effect.gen(function* () {
              if (invoiceMode === "none") {
                yield* checkEmptyInstalledInvoices({
                  locale: reservations.locale,
                  web,
                  ownApp,
                });
                return undefined;
              }
              if (!fulfilled.invoice || !firstCrossBuyer) {
                return yield* Effect.die(
                  "Expected issued invoice and linked cross-buyer."
                );
              }
              const readers = {
                locale: reservations.locale,
                ownOrigin,
                siblingOrigin,
                date,
                orderId: bookingResult.orderId,
                expectedPrice: bookingResult.expectedPrice,
                buyerName: reservations.contact.name,
                invoice: fulfilled.invoice,
                owner: { web, app: ownApp },
                crossBuyer: {
                  web: firstCrossBuyer.web(routes),
                  app: firstCrossBuyer.app(routes.app, ownOrigin),
                },
                bystander: {
                  web: bystander.web(routes),
                  app: bystanderApp,
                },
                siblingCustomer: {
                  web: siblingCustomer.web(routes),
                  app: siblingApp,
                },
                guest: {
                  web: routes.web(""),
                  app: guestApp,
                },
              };
              const priorInvoicePdfText = yield* checkInstalledInvoiceAccess({
                ...readers,
                phase: "issued",
              });
              return { readers, priorInvoicePdfText };
            });
            const ownerMcp = yield* readReservations(
              customer,
              "Synthetic Preview Owner Reader"
            );
            const beforeReads = countToolCalls();
            const order = {
              orderId: bookingResult.orderId,
              locale: reservations.locale,
            };
            yield* ownerMcp.expectReservations({
              ...order,
              booking: {
                expectedPrice: bookingResult.expectedPrice,
                interval,
              },
            });
            expect(countToolCalls() - beforeReads).toBe(2);
            yield* ownerMcp.expectWriteToolRefused();
            expect(countToolCalls() - beforeReads).toBe(3);

            yield* ownerMcp.disconnect();
            const bystanderMcp = yield* readReservations(
              bystander,
              "Synthetic Preview Bystander Reader"
            );
            const beforeBystanderReads = countToolCalls();
            yield* bystanderMcp.expectReservations(order);
            expect(countToolCalls() - beforeBystanderReads).toBe(2);
            expect(application.tasks.duplicates).toEqual([
              bookingResult.paidTaskName,
              bookingResult.paidTaskName,
            ]);
            expect(application.tasks.submitted).toHaveLength(0);
            // Exercise a new withdrawal on paid bookings. Recovered orders
            // also cover seeing a prior receipt after the feature closes.
            if (firstDecision === "approved") {
              const { checkInstalledWithdrawal } = yield* Effect.promise(
                () => import("./preview-withdrawal.test-utils")
              );
              yield* checkInstalledWithdrawal({
                locale: reservations.locale,
                contract: {
                  kind: "reservation",
                  orderId: bookingResult.orderId,
                },
                accountId: customer.accountId,
                web,
                bystander: bystander.web(routes),
                database,
                paid: bookingResult.expectedPrice,
                ...(platform !== "web" && {
                  app: {
                    owner: ownApp,
                    bystander: bystanderApp,
                    sibling: siblingApp,
                    platform,
                  },
                }),
              });
              const withdrawn = yield* account(web);
              if (
                withdrawn.kind !== "linked" ||
                withdrawn.history.kind !== "available"
              ) {
                return yield* Effect.die(
                  "Missing account history after the withdrawal"
                );
              }
              const { current: upcoming, past } = withdrawn.history.groups;
              expect(upcoming).toHaveLength(0);
              expect(past).toHaveLength(1);
              expect(past[0]?.workspaceReservationId).toBe(
                bookingResult.orderId
              );
              expect(past[0]?.status).toBe("cancelled");
              expect(past[0]?.withdrawal?.eligible).not.toBe(true);
              expect(past[0]?.onSite === undefined).toBe(true);
              yield* checkInstalledHistory(
                withdrawn.history,
                reservations.locale,
                "cancelled",
                false
              );
              if (documents) {
                const { readers, priorInvoicePdfText } = documents;
                const { correctiveDocumentNumber } = yield* Effect.promise(() =>
                  verifyCancelledInvoiceState({
                    database,
                    invoice: readers.invoice,
                  })
                );
                yield* checkInstalledInvoiceAccess({
                  ...readers,
                  phase: "cancelled",
                  correctiveDocumentNumber,
                  priorInvoicePdfText,
                });
              }
            } else {
              yield* insertContractWithdrawal(database.db, {
                contractId: bookingResult.orderId,
                accountId: customer.accountId,
                amount: { value: 6_723, currency: "CZK", exponent: 2 },
              });
              yield* checkInstalledStatusPage(
                web,
                reservations.locale,
                bookingResult.orderId,
                "reservation-withdrawn",
                "CZK\u00a067.23"
              );
            }
            yield* checkInstalledStatusPage(
              bystander.web(routes),
              reservations.locale,
              bookingResult.orderId,
              "missing"
            );
            yield* checkInstalledStatusPage(
              routes.web(""),
              reservations.locale,
              bookingResult.orderId,
              "reservation-sign-in"
            );
            return { ...bookingResult, invoice: fulfilled.invoice };
          })
        );
      };
      const firstBooking = await exercise(
        one,
        two,
        firstSendId,
        firstSuite.database,
        firstCustomer,
        firstBystander,
        secondCustomer,
        {
          web: "en-US",
          native: "de-DE",
          pwa: "vi-VN",
          rejected: "cs-CZ",
        },
        {
          kind: "book-and-verify",
          deploymentOrigin: firstBinding.deployment.origin,
          locale: "en-US",
          contact: firstBookingContact,
          fulfill: async (booking, database, receiver) => {
            const paidBookingContinuation = await verifyPaidBookingState({
              database,
              booking,
              authorAccountId: firstCustomer.accountId,
              dotyposCustomerId: firstBookingCustomerId,
              tableId: firstDotypos.tableId,
              dotypos: firstDotypos,
            });
            expect(paidBookingContinuation.paidFulfillmentTask.topic).toBe(
              "workspace-paid-fulfillment"
            );
            return fulfillPaidBooking(
              pair,
              paidBookingContinuation,
              database,
              firstBinding.deployment.origin,
              secondBinding.deployment.origin,
              firstBookingContact.email,
              receiver,
              { first: firstProviders, second: secondProviders },
              {
                mode: invoiceMode,
                locale: "en-US",
                buyerName: firstBookingContact.name,
                expectedPrice: booking.expectedPrice,
              }
            );
          },
        }
      );
      if (!firstBooking) {
        throw new Error("Expected completed open-space booking result.");
      }
      if (!two.tasks) {
        throw new Error("Expected sibling preview task queue.");
      }
      await verifySiblingUntouched({
        database: secondSuite.database,
        dotypos: secondDotypos,
        tasks: two.tasks,
      });

      const firstWithdrawnAt = await readConsentWithdrawnAt(
        firstSuite.database,
        sharedCustomerId
      );
      expect(firstWithdrawnAt).not.toBeNull();
      expect(
        await readConsentWithdrawnAt(firstSuite.database, bystanderCustomerId)
      ).toBeNull();
      expect(
        await readConsentWithdrawnAt(secondSuite.database, sharedCustomerId)
      ).toBeNull();
      expect(
        await readUserLocalePreference(
          firstSuite.database,
          firstCustomer.accountId
        )
      ).toBe("vi-VN");
      expect(
        await readUserLocalePreference(
          firstSuite.database,
          firstBystander.accountId
        )
      ).toBeNull();
      expect(
        await readUserLocalePreference(
          secondSuite.database,
          secondCustomer.accountId
        )
      ).toBeNull();
      expect(
        await readUserLocalePreference(
          secondSuite.database,
          secondBystander.accountId
        )
      ).toBeNull();

      await exercise(
        two,
        one,
        secondSendId,
        secondSuite.database,
        secondCustomer,
        secondBystander,
        firstCustomer,
        {
          web: "sk-SK",
          native: "uk-UA",
          pwa: "hi-IN",
          rejected: "cs-CZ",
        },
        {
          kind: "expect-empty",
          foreignOrderId: firstBooking.orderId,
          expectedPrice: firstBooking.expectedPrice,
          ...(firstBooking.invoice && {
            foreignInvoiceId: firstBooking.invoice.id,
          }),
        }
      );

      expect(
        await readConsentWithdrawnAt(secondSuite.database, sharedCustomerId)
      ).not.toBeNull();
      expect(
        await readConsentWithdrawnAt(firstSuite.database, sharedCustomerId)
      ).toEqual(firstWithdrawnAt);
      expect(
        await readConsentWithdrawnAt(firstSuite.database, bystanderCustomerId)
      ).toBeNull();
      expect(
        await readUserLocalePreference(
          secondSuite.database,
          secondCustomer.accountId
        )
      ).toBe("hi-IN");
      expect(
        await readUserLocalePreference(
          secondSuite.database,
          secondBystander.accountId
        )
      ).toBeNull();
      expect(
        await readUserLocalePreference(
          firstSuite.database,
          firstCustomer.accountId
        )
      ).toBe("vi-VN");
      expect(
        await readUserLocalePreference(
          firstSuite.database,
          firstBystander.accountId
        )
      ).toBeNull();

      await verifySiblingUntouched({
        database: secondSuite.database,
        dotypos: secondDotypos,
        tasks: two.tasks,
      });
    },
    {
      website: { online_withdrawal: firstDecision === "approved" },
      first: { online_withdrawal: firstDecision === "approved" },
    }
  );
