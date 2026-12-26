import { CustomerCheckoutStart } from "@deskohub/workspace-customer-api";
import { expect, type Page } from "@playwright/test";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { getAccountSectionPath } from "@/features/account/routes";
import { m } from "@/features/i18n";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  makeWorkspaceE2ECaseIdentities,
  type WorkspaceE2ECaseLinkedAccount,
} from "../account/case-identities";
import { resolveWorkspaceE2ESessionSigningSecret } from "../account/seeded-session";
import { openPage, waitForPageUrl, waitForReactHandler } from "../browser";
import type { E2EBrowserSession } from "../browser-session";
import { workspaceE2EMaximumSameDateCoworkReservations } from "../capacity";
import { makeCoworkCheckoutData } from "../checkout/data";
import { isNexiHostedPaymentUrl } from "../checkout/nexi-hosted-page";
import { completeNexiHostedPayment } from "../checkout/nexi-hosted-payment";
import { nexiSandboxTestCard } from "../checkout/nexi-sandbox-test-card";
import { toReservationStep } from "../checkout/reservation-form-preparation";
import {
  expectsSavedPaymentMethods,
  getConfig,
  getDatasourceConfig,
} from "../config";
import { WorkspaceE2EHostedPaymentPermitService } from "../coordination/hosted-payment-permit.service";
import type { WorkspaceE2EEnvironment } from "../e2e-env";
import { toWorkspaceE2EError, workspaceE2EError } from "../errors";
import { waitForAppDelivery } from "../integrations/app-delivery";
import {
  replayPaymentWebhook,
  requireProviderSessionRowAfterRedirect,
  validatePostgres,
} from "../integrations/database";
import {
  savedPaymentCardCaseId,
  savedPaymentCardRecipientLabel,
} from "../playwright-checkout/case-catalog";
import { bindCheckoutContact } from "../referrals/checkout";
import type { WorkspaceE2ERunId } from "../run-identifiers";
import { workspaceE2ESavedPaymentCardCaseTimeout } from "../timeouts";
import type {
  CheckoutFlowState,
  WorkspaceE2ECase,
  WorkspaceE2ECaseContext,
} from "../types";
import { executeCheckoutFlow } from "./checkout";

const locale = "en-US";
const localized = { locale } as const;
const billingPath = getAccountSectionPath(locale, "billing");
const expectedCardBrand = "Visa";
const expectedCardSuffix = nexiSandboxTestCard.number.slice(-4);

const addCardSelector = '[data-slot="saved-card-add"]';
const savedCardSelector = '[data-slot="saved-card"]';
const removeCardSelector = '[data-slot="saved-card-remove"], button';
const removeCardHydrationSelector =
  '[data-slot="saved-card"] [data-slot="saved-card-remove"], [data-slot="saved-card"] button';
const removeConfirmSelector = '[data-slot="saved-card-remove-confirm"]';
const noticeStatusSelector = '[data-slot="saved-card-notice"] [role="status"]';
const emptyStateSelector = '[data-slot="saved-cards-empty"]';
const savedCardsSettledSelector =
  '[data-slot="saved-card"], [data-slot="saved-cards-empty"], [data-slot="saved-cards-unavailable"]';
const checkoutSavedCardSelector = 'input[data-slot="checkout-saved-card"]';
const savedCardAccountName = "Workspace E2E Saved Card Customer";

/**
 * Matches the Workspace Billing URL Nexi's return route redirects back to
 * (with or without the transient `cardFlow` query parameter).
 */
export const isSavedCardBillingUrl = (
  url: string | undefined,
  baseUrl: string
): boolean => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const expected = new URL(billingPath, baseUrl);
    return (
      parsed.origin === expected.origin && parsed.pathname === expected.pathname
    );
  } catch {
    return false;
  }
};

/** The app's order-status page after its hosted card payment returns. */
export const isAppReservationPaymentReturnUrl = (
  url: string | undefined,
  baseUrl: string
): boolean => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const expected = new URL("/app/reservations/", baseUrl);
    return (
      parsed.origin === expected.origin &&
      /^\/app\/reservations\/[^/]+$/.test(parsed.pathname) &&
      parsed.searchParams.get("after") === "payment"
    );
  } catch {
    return false;
  }
};

const removeSavedCardInUi = Effect.fn("E2E.removeSavedCardInUi")(function* ({
  session,
  timeoutMs,
}: {
  readonly session: E2EBrowserSession;
  readonly timeoutMs: number;
}) {
  yield* waitForReactHandler(session, removeCardHydrationSelector, "onClick", {
    timeoutMs,
  });

  yield* session.use("click remove saved card", async (page) => {
    const cardRow = page.locator(savedCardSelector).first();
    const removeButton = cardRow
      .locator(removeCardSelector)
      .filter({ visible: true });
    await removeButton.waitFor({ state: "visible", timeout: timeoutMs });
    await removeButton.click({ timeout: timeoutMs });
  });

  yield* session.use("confirm remove saved card", async (page) => {
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ state: "visible", timeout: timeoutMs });
    const confirmButton = dialog
      .locator(removeConfirmSelector)
      .filter({ visible: true });
    await confirmButton.waitFor({ state: "visible", timeout: timeoutMs });
    await confirmButton.click({ timeout: timeoutMs });
  });
});

// Use a date with capacity left after the other planned open-space bookings.
export const availableSavedCardDate = (
  dates: readonly string[],
  cases: readonly Pick<WorkspaceE2ECase, "checkoutStates">[]
) => {
  const bookings = cases.flatMap(({ checkoutStates }) => checkoutStates);
  return dates.findLast(
    (date) =>
      bookings.filter(
        ({ data }) =>
          data.date === date &&
          data.expectedReservationDetails.kind === "cowork" &&
          data.expectedReservationDetails.entryTier === "open-space"
      ).length <
      workspaceE2EMaximumSameDateCoworkReservations["open-space"] - 1
  );
};

export const expectSavedCardBilling = async (
  page: Page,
  enabled: boolean,
  timeout: number
) => {
  const heading = page.getByRole("heading", {
    exact: true,
    name: m.accountBillingPaymentMethodsTitle({}, localized),
  });
  if (!enabled) {
    await expect(heading).toHaveCount(0, { timeout });
    await expect(page.locator(addCardSelector)).toHaveCount(0, { timeout });
    await expect(page.locator(savedCardSelector)).toHaveCount(0, { timeout });
    return;
  }
  await expect(heading).toBeVisible({ timeout });
  await expect(page.locator(emptyStateSelector)).toBeVisible({ timeout });
};

export const makeSavedPaymentCardCase = ({
  checkoutDate,
  environment,
  runId,
}: {
  readonly checkoutDate: string;
  readonly environment: WorkspaceE2EEnvironment;
  readonly runId: WorkspaceE2ERunId;
}): WorkspaceE2ECase => {
  const config = getConfig(environment);
  const { timeouts } = config;
  const billingUrl = new URL(billingPath, config.baseUrl).href;
  const datasourceConfig = getDatasourceConfig(environment);
  const identities = makeWorkspaceE2ECaseIdentities<
    typeof savedPaymentCardRecipientLabel
  >({
    baseUrl: config.baseUrl,
    datasourceConfig,
    displayName: () => savedCardAccountName,
    journalOwnerId: savedPaymentCardCaseId,
    runId,
    secret: resolveWorkspaceE2ESessionSigningSecret(environment),
  });
  const checkoutData = {
    ...bindCheckoutContact(
      makeCoworkCheckoutData(
        config.baseUrl,
        checkoutDate,
        "saved-card-payment"
      ),
      identities.describe(savedPaymentCardRecipientLabel)
    ),
    savedCard: true as const,
  };

  let seededAccount: WorkspaceE2ECaseLinkedAccount | undefined;
  let cardEnrollmentStarted = false;
  let cardRemoved = false;
  const paymentState = { data: checkoutData };
  const appPaymentState: CheckoutFlowState = {
    data: checkoutData,
  };

  return {
    checkoutStates: [paymentState, appPaymentState],
    // Best-effort fail-fast cleanup run during case-finalization (after
    // onFailure captures artifacts and outside the case watchdog): if
    // enrollment started and UI removal did not complete, open a separate
    // browser session, remove any saved card, and wait for removal to settle.
    cleanup: Effect.fn("E2E.savedPaymentCardCleanup")(
      function* ({ openSeparateSession }) {
        if (!cardEnrollmentStarted || cardRemoved || !seededAccount) return;
        const account = seededAccount;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const cleanupSession = yield* Effect.acquireRelease(
              openSeparateSession("saved-card-cleanup"),
              (separate) =>
                separate
                  .close()
                  .pipe(
                    Effect.timeoutOption(timeouts.browserSessionClose),
                    Effect.ignore
                  ),
              { interruptible: true }
            );
            yield* identities.signIn(account, {
              openSession: Effect.succeed(cleanupSession),
            });
            yield* openPage(cleanupSession, config, billingUrl, {
              timeoutMs: timeouts.browserAction,
            });
            yield* cleanupSession.use(
              "wait for saved cards list to settle",
              async (page) => {
                await page.locator(savedCardsSettledSelector).first().waitFor({
                  state: "visible",
                  timeout: timeouts.browserAction,
                });
              }
            );
            const hasCard = yield* cleanupSession
              .use("check leftover saved card", async (page) => {
                const count = await page.locator(savedCardSelector).count();
                return count > 0;
              })
              .pipe(Effect.orElseSucceed(() => false));
            if (!hasCard) return;
            yield* removeSavedCardInUi({
              session: cleanupSession,
              timeoutMs: timeouts.browserAction,
            });
            yield* cleanupSession.use(
              "wait for cleanup card removal to settle",
              async (page) => {
                await page
                  .locator(emptyStateSelector)
                  .filter({ visible: true })
                  .waitFor({
                    state: "visible",
                    timeout: timeouts.browserAction,
                  });
              }
            );
          })
        ).pipe(Effect.ignore);
      },
      (effect) =>
        effect.pipe(Effect.timeoutOption(timeouts.cleanupAction), Effect.asVoid)
    ),
    id: savedPaymentCardCaseId,
    timeoutMs: workspaceE2ESavedPaymentCardCaseTimeout(timeouts),
    execute: Effect.fn("E2E.savedPaymentCard")(function* ({
      openSeparateSession,
      openSession,
      runStep,
    }: WorkspaceE2ECaseContext) {
      if (config.paymentProvider === "mock") {
        return yield* workspaceE2EError(
          "Saved payment card E2E requires Nexi sandbox (not mock payment mode)"
        );
      }

      const account = yield* runStep({
        execute: Effect.gen(function* () {
          const seeded = yield* identities.seedLinkedAccount(
            savedPaymentCardRecipientLabel
          );
          seededAccount = seeded;
          yield* identities.signIn(seeded, { openSession });
          return seeded;
        }),
        id: "seed-saved-card-account",
        timeoutMs: timeouts.datasource,
      });

      const session = yield* openSession;

      yield* runStep({
        execute: Effect.gen(function* () {
          yield* openPage(session, config, billingUrl, {
            timeoutMs: timeouts.browserNavigation,
          });
          yield* session.use("wait for Billing details", async (page) => {
            await page
              .getByRole("heading", {
                exact: true,
                name: m.accountBillingDetailsTitle({}, localized),
              })
              .waitFor({
                state: "visible",
                timeout: timeouts.uiTransition,
              });
          });
        }),
        id: "open-account-billing",
        timeoutMs: timeouts.browserNavigation + timeouts.uiTransition,
      });

      const enabled = expectsSavedPaymentMethods(
        environment.WORKSPACE_E2E_PR_NUMBER
      );
      yield* runStep({
        execute: session.use(
          "verify saved payment methods availability",
          (page) => expectSavedCardBilling(page, enabled, timeouts.uiTransition)
        ),
        id: enabled
          ? "verify-saved-payment-methods-visible"
          : "verify-saved-payment-methods-hidden",
        timeoutMs: timeouts.uiTransition,
      });
      if (!enabled) {
        const appAccountUrl = new URL("/app/account", config.baseUrl);
        yield* runStep({
          execute: Effect.gen(function* () {
            yield* openPage(session, config, appAccountUrl.href, {
              timeoutMs: timeouts.browserNavigation,
            });
            yield* session.use(
              "verify saved payment methods are hidden in the app account",
              async (page) => {
                await expect(
                  page.getByText(/^(Billing details|Fakturační údaje)$/).first()
                ).toBeVisible({ timeout: timeouts.uiTransition });
                await expect(
                  page.getByText(/^(Payment methods|Platební metody)$/, {
                    exact: true,
                  })
                ).toHaveCount(0, { timeout: timeouts.uiTransition });
              }
            );
            yield* openPage(
              session,
              config,
              new URL("/app/account/payment-methods", config.baseUrl).href,
              { timeoutMs: timeouts.browserNavigation }
            );
            yield* session.use(
              "verify direct app payment-method access returns to Account",
              async (page) => {
                await expect
                  .poll(() => new URL(page.url()).pathname, {
                    timeout: timeouts.uiTransition,
                  })
                  .toBe("/app/account");
                await expect(
                  page.getByText(/^(Billing details|Fakturační údaje)$/).first()
                ).toBeVisible({ timeout: timeouts.uiTransition });
                await expect(
                  page.getByText(/^(Payment methods|Platební metody)$/, {
                    exact: true,
                  })
                ).toHaveCount(0);
                await expect(
                  page.getByRole("button", {
                    name: /^(Add a card|Přidat kartu)$/,
                  })
                ).toHaveCount(0);
              }
            );
          }),
          id: "verify-saved-payment-methods-hidden-in-app",
          timeoutMs: 2 * timeouts.browserNavigation + timeouts.uiTransition,
        });
        return;
      }

      yield* waitForReactHandler(session, addCardSelector, "onClick", {
        timeoutMs: timeouts.uiTransition,
      });

      const hostedPaymentPermit = yield* WorkspaceE2EHostedPaymentPermitService;
      yield* hostedPaymentPermit.withPermit(
        "saved-card-enrollment",
        runStep({
          execute: Effect.gen(function* () {
            cardEnrollmentStarted = true;
            yield* session.use("start saved card enrollment", async (page) => {
              const addButton = page
                .locator(addCardSelector)
                .filter({ visible: true });
              await addButton.waitFor({
                state: "visible",
                timeout: timeouts.browserAction,
              });
              await addButton.click({ timeout: timeouts.browserAction });
            });

            yield* waitForPageUrl({
              description: "Nexi hosted card verification page",
              matches: isNexiHostedPaymentUrl,
              session,
              timeoutMs: timeouts.providerTransition,
            });

            yield* completeNexiHostedPayment({
              data: {
                email: account.email,
                name: account.name,
              },
              isReturnUrl: (url) => isSavedCardBillingUrl(url, config.baseUrl),
              session,
              timeouts,
            });

            yield* waitForPageUrl({
              description: "Account billing return URL",
              matches: (url) => isSavedCardBillingUrl(url, config.baseUrl),
              session,
              timeoutMs: timeouts.providerTransition,
            });
          }),
          id: "complete-nexi-card-enrollment",
          timeoutMs: timeouts.hostedPayment,
        })
      );

      yield* runStep({
        execute: session.use(
          "verify saved card and confirmation notice",
          async (page) => {
            const status = page.locator(noticeStatusSelector);
            await expect(status).toContainText(
              m.accountSavedCardFlowConfirmed({}, localized),
              { timeout: timeouts.uiTransition }
            );

            const cards = page.locator(savedCardSelector);
            await expect(cards).toHaveCount(1, {
              timeout: timeouts.uiTransition,
            });
            await expect(cards.first()).toContainText(expectedCardBrand, {
              timeout: timeouts.browserAction,
            });
            await expect(cards.first()).toContainText(expectedCardSuffix, {
              timeout: timeouts.browserAction,
            });
          }
        ),
        id: "verify-saved-card-and-notice",
        timeoutMs: timeouts.uiTransition,
      });

      yield* runStep({
        execute: Effect.gen(function* () {
          yield* session.use("reload billing page", async (page) => {
            await page.reload({
              timeout: timeouts.browserNavigation,
              waitUntil: "domcontentloaded",
            });
          });
          yield* session.use(
            "verify saved card persists after reload",
            async (page) => {
              const cards = page.locator(savedCardSelector);
              await expect(cards).toHaveCount(1, {
                timeout: timeouts.uiTransition,
              });
              await expect(cards.first()).toContainText(expectedCardBrand, {
                timeout: timeouts.browserAction,
              });
              await expect(cards.first()).toContainText(expectedCardSuffix, {
                timeout: timeouts.browserAction,
              });
            }
          );
        }),
        id: "verify-saved-card-persists-after-reload",
        timeoutMs: timeouts.browserNavigation + timeouts.uiTransition,
      });

      yield* executeCheckoutFlow({
        openSeparateSession,
        config,
        data: checkoutData,
        datasourceConfig,
        flow: {
          id: "saved-card-payment-cowork",
          toReservationPreparation: toReservationStep,
        },
        openSession,
        payPageSteps: () => [
          {
            execute: session.use(
              "select the saved card for checkout",
              async (page) => {
                const savedCard = page.locator(checkoutSavedCardSelector);
                await savedCard.waitFor({
                  state: "visible",
                  timeout: timeouts.uiTransition,
                });
                await savedCard.check({ timeout: timeouts.browserAction });
                await expect(savedCard).toBeChecked();
              }
            ),
            id: "select-saved-card-for-checkout",
            timeoutMs: timeouts.uiTransition,
          },
        ],
        runStep,
        state: paymentState,
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.mapError((cause) =>
          toWorkspaceE2EError("run saved-card reservation payment", cause)
        )
      );

      yield* runStep({
        execute: Effect.gen(function* () {
          yield* openPage(session, config, billingUrl, {
            timeoutMs: timeouts.browserNavigation,
          });
          yield* session.use(
            "verify saved card remains after payment",
            async (page) => {
              const card = page.locator(savedCardSelector);
              await expect(card).toHaveCount(1, {
                timeout: timeouts.uiTransition,
              });
              await expect(card.first()).toContainText(expectedCardBrand, {
                timeout: timeouts.browserAction,
              });
              await expect(card.first()).toContainText(expectedCardSuffix, {
                timeout: timeouts.browserAction,
              });
            }
          );
        }),
        id: "verify-saved-card-remains-after-payment",
        timeoutMs: timeouts.browserNavigation + timeouts.uiTransition,
      });

      yield* runStep({
        execute: Effect.gen(function* () {
          yield* removeSavedCardInUi({
            session,
            timeoutMs: timeouts.uiTransition,
          });
          yield* session.use(
            "verify saved card removed notice and empty state",
            async (page) => {
              const status = page.locator(noticeStatusSelector);
              await expect(status).toContainText(
                m.accountSavedCardRemoved({}, localized),
                { timeout: timeouts.uiTransition }
              );
              await expect(page.locator(savedCardSelector)).toHaveCount(0, {
                timeout: timeouts.uiTransition,
              });
              await expect(
                page.locator(emptyStateSelector).filter({ visible: true })
              ).toBeVisible({ timeout: timeouts.uiTransition });
            }
          );
          cardRemoved = true;
        }),
        id: "remove-saved-card",
        timeoutMs: timeouts.uiTransition + timeouts.providerTransition,
      });

      yield* runStep({
        execute: Effect.gen(function* () {
          yield* session.use(
            "reload billing page after removal",
            async (page) => {
              await page.reload({
                timeout: timeouts.browserNavigation,
                waitUntil: "domcontentloaded",
              });
            }
          );
          yield* session.use(
            "verify removed card stays absent after reload",
            async (page) => {
              await expect(
                page.locator(emptyStateSelector).filter({ visible: true })
              ).toBeVisible({ timeout: timeouts.uiTransition });
              await expect(page.locator(savedCardSelector)).toHaveCount(0, {
                timeout: timeouts.browserAction,
              });
            }
          );
        }),
        id: "verify-removed-card-persists-after-reload",
        timeoutMs: timeouts.browserNavigation + timeouts.uiTransition,
      });

      // The Expo export shares the synthetic customer's session with the
      // website. Exercise its real customer API and hosted return end to end.
      const appUrl = new URL("/app/account/payment-methods", config.baseUrl);
      const isAppReturn = (value: string | undefined) => {
        if (!value || !URL.canParse(value)) return false;
        const url = new URL(value);
        return url.origin === appUrl.origin && url.pathname === appUrl.pathname;
      };
      yield* runStep({
        id: "open-app-payment-methods",
        timeoutMs: timeouts.browserNavigation + timeouts.uiTransition,
        execute: Effect.gen(function* () {
          yield* openPage(session, config, appUrl.href, {
            timeoutMs: timeouts.browserNavigation,
          });
          yield* session.use(
            "wait for the app's empty payment methods",
            async (page) => {
              const decline = page.getByRole("button", {
                name: /^(Decline|Odmítnout)$/,
              });
              await page.addLocatorHandler(decline, async (button) => {
                await button.click({ timeout: timeouts.browserAction });
              });
              await expect(
                page.getByText(/^(No saved cards|Žádné uložené karty)$/)
              ).toBeVisible({ timeout: timeouts.uiTransition });
            }
          );
        }),
      });
      yield* hostedPaymentPermit.withPermit(
        "saved-card-enrollment",
        runStep({
          id: "complete-app-nexi-enrollment",
          timeoutMs: timeouts.hostedPayment,
          execute: Effect.gen(function* () {
            cardRemoved = false;
            yield* session.use(
              "open hosted enrollment from the app",
              async (page) => {
                await page
                  .getByRole("button", { name: /^(Add a card|Přidat kartu)$/ })
                  .click({ timeout: timeouts.browserAction });
              }
            );
            yield* waitForPageUrl({
              description: "App Nexi hosted enrollment",
              matches: isNexiHostedPaymentUrl,
              session,
              timeoutMs: timeouts.providerTransition,
            });
            yield* completeNexiHostedPayment({
              data: { email: account.email, name: account.name },
              isReturnUrl: isAppReturn,
              session,
              timeouts,
            });
            yield* waitForPageUrl({
              description: "App payment methods return",
              matches: isAppReturn,
              session,
              timeoutMs: timeouts.providerTransition,
            });
            yield* session.use(
              "verify the masked card in the app",
              async (page) => {
                await expect(
                  page.getByRole("button", {
                    name: new RegExp(expectedCardSuffix),
                  })
                ).toBeVisible({ timeout: timeouts.uiTransition });
              }
            );
          }),
        })
      );
      // Use the app's Book again route to select the allocated date even
      // when the checkout shard falls outside the current calendar month.
      const appBookUrl = new URL("/app/book/cowork", config.baseUrl);
      appBookUrl.searchParams.set("date", checkoutDate);
      appBookUrl.searchParams.set("tier", "open-space");
      yield* runStep({
        id: "prepare-app-saved-card-checkout",
        timeoutMs: timeouts.browserNavigation + 3 * timeouts.uiTransition,
        execute: Effect.gen(function* () {
          yield* openPage(session, config, appBookUrl.href, {
            timeoutMs: timeouts.browserNavigation,
          });
          yield* session.use(
            "review an app booking on the allocated date",
            async (page) => {
              await page
                .getByRole("button", { name: /^(Continue|Pokračovat)$/ })
                .click({ timeout: timeouts.uiTransition });
              appPaymentState.startedAt = new Date();
              const [response] = await Promise.all([
                page.waitForResponse(
                  (response) => {
                    const url = new URL(response.url());
                    return (
                      url.origin === appBookUrl.origin &&
                      url.pathname.endsWith("/checkouts") &&
                      response.request().method() === "POST"
                    );
                  },
                  { timeout: timeouts.uiTransition }
                ),
                page
                  .getByRole("button", {
                    name: /^(Continue to review|Pokračovat ke shrnutí)$/,
                  })
                  .click({ timeout: timeouts.uiTransition }),
              ]);
              const checkout = Schema.decodeUnknownOption(
                CustomerCheckoutStart
              )(await response.json());
              if (checkout._tag === "None" || checkout.value.status !== "ready")
                throw new Error("App checkout did not reach payment review");
              appPaymentState.orderId = workspaceReservationIdSchema.make(
                checkout.value.orderId
              );
              const savedCard = page.getByRole("radio", {
                name: new RegExp(expectedCardSuffix),
              });
              await expect(savedCard).toBeVisible({
                timeout: timeouts.uiTransition,
              });
              await savedCard.click({ timeout: timeouts.browserAction });
              await expect(savedCard).toBeChecked();
              const agreement = page.getByRole("checkbox", {
                name: /^(I agree|Souhlasím)/,
              });
              await agreement.click({ timeout: timeouts.browserAction });
              await expect(agreement).toBeChecked();
            }
          );
        }),
      });
      const appOrderId = appPaymentState.orderId;
      if (!appOrderId)
        return yield* workspaceE2EError(
          "App order missing after reservation review"
        );
      const appPaymentUrl = (value: string | undefined) =>
        isAppReservationPaymentReturnUrl(value, config.baseUrl) &&
        value !== undefined &&
        new URL(value).pathname ===
          `/app/reservations/${encodeURIComponent(appOrderId)}`;
      const providerRow = yield* hostedPaymentPermit.withPermit(
        "saved-card-payment",
        runStep({
          id: "pay-app-reservation-with-saved-card",
          timeoutMs: timeouts.hostedPayment,
          execute: Effect.gen(function* () {
            yield* session.use(
              "submit saved-card payment in the app",
              async (page) => {
                await page
                  .getByRole("button", {
                    name: /^(Order and pay|Objednat a zaplatit)/,
                  })
                  .click({ timeout: timeouts.browserAction });
              }
            );
            yield* waitForPageUrl({
              description: "Nexi saved-card payment from the app",
              matches: isNexiHostedPaymentUrl,
              session,
              timeoutMs: timeouts.providerTransition,
            });
            const row = yield* requireProviderSessionRowAfterRedirect(
              appOrderId,
              {
                paymentProvider: "nexi",
                savedCard: true,
                timeoutMs: timeouts.browserAction,
                onRow: (value) => {
                  appPaymentState.checkoutRow = value;
                },
              }
            );
            yield* completeNexiHostedPayment({
              data: {
                email: account.email,
                name: account.name,
                savedCard: true,
              },
              isReturnUrl: appPaymentUrl,
              session,
              timeouts,
            });
            yield* waitForPageUrl({
              description: "app reservation after saved-card payment",
              matches: appPaymentUrl,
              session,
              timeoutMs: timeouts.providerTransition,
            });
            return row;
          }),
        })
      );
      yield* runStep({
        id: "verify-app-nexi-payment",
        permit: "provider-verification",
        execute: replayPaymentWebhook(config, providerRow).pipe(
          Effect.provide(FetchHttpClient.layer)
        ),
        timeoutMs: timeouts.providerTransition,
      });
      yield* runStep({
        id: "wait-for-app-reservation-delivery",
        timeoutMs: timeouts.appDeliveryStep,
        execute: waitForAppDelivery(datasourceConfig, appOrderId),
      });
      yield* runStep({
        id: "confirm-app-reservation",
        timeoutMs: timeouts.datasource + timeouts.uiTransition,
        execute: Effect.gen(function* () {
          appPaymentState.checkoutRow = yield* validatePostgres(
            { ...datasourceConfig, paymentProvider: "nexi" },
            appPaymentState.data,
            appOrderId
          );
          yield* session.use(
            "verify the paid reservation in the app",
            async (page) => {
              await expect(
                page
                  .getByText(/^(Confirmed|Potvrzeno|Potvrzená)$/)
                  .filter({ visible: true })
                  .first()
              ).toBeVisible({ timeout: timeouts.uiTransition });
            }
          );
        }),
      });
      yield* runStep({
        id: "remove-app-saved-card",
        timeoutMs: timeouts.browserNavigation + timeouts.providerTransition,
        execute: Effect.gen(function* () {
          yield* openPage(session, config, appUrl.href, {
            timeoutMs: timeouts.browserNavigation,
          });
          yield* session.use(
            "verify card remains available after app checkout",
            async (page) => {
              await expect(
                page.getByRole("button", {
                  name: new RegExp(expectedCardSuffix),
                })
              ).toBeVisible({ timeout: timeouts.uiTransition });
            }
          );
          yield* session.use(
            "remove in the app and confirm in Billing",
            async (page) => {
              await page
                .getByRole("button", { name: new RegExp(expectedCardSuffix) })
                .click({ timeout: timeouts.browserAction });
              await page
                .getByRole("alertdialog")
                .getByRole("button", { name: /^(Remove|Odebrat)$/ })
                .click({ timeout: timeouts.browserAction });
              await expect(
                page.getByText(/^(No saved cards|Žádné uložené karty)$/)
              ).toBeVisible({ timeout: timeouts.uiTransition });
              await page.goto(billingUrl, {
                waitUntil: "domcontentloaded",
                timeout: timeouts.browserNavigation,
              });
              await expect(page.locator(emptyStateSelector)).toBeVisible({
                timeout: timeouts.uiTransition,
              });
              cardRemoved = true;
            }
          );
        }),
      });
    }),
  };
};
