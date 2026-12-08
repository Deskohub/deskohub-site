import { expect } from "@playwright/test";
import { Effect } from "effect";
import { getAccountSectionPath } from "@/features/account/routes";
import { m } from "@/features/i18n";
import {
  makeWorkspaceE2ECaseIdentities,
  type WorkspaceE2ECaseLinkedAccount,
} from "../account/case-identities";
import { resolveWorkspaceE2ESessionSigningSecret } from "../account/seeded-session";
import { openPage, waitForPageUrl, waitForReactHandler } from "../browser";
import type { E2EBrowserSession } from "../browser-session";
import { isNexiHostedPaymentUrl } from "../checkout/nexi-hosted-page";
import { completeNexiHostedPayment } from "../checkout/nexi-hosted-payment";
import { nexiSandboxTestCard } from "../checkout/nexi-sandbox-test-card";
import { getConfig, getDatasourceConfig } from "../config";
import { WorkspaceE2EHostedPaymentPermitService } from "../coordination/hosted-payment-permit.service";
import type { WorkspaceE2EEnvironment } from "../e2e-env";
import { workspaceE2EError } from "../errors";
import {
  savedPaymentCardCaseId,
  savedPaymentCardRecipientLabel,
} from "../playwright-checkout/case-catalog";
import type { WorkspaceE2ERunId } from "../run-identifiers";
import type { WorkspaceE2ECase, WorkspaceE2ECaseContext } from "../types";

const locale = "en-US";
const localized = { locale } as const;
const billingPath = getAccountSectionPath(locale, "billing");
const expectedCardBrand = "Visa";
const expectedCardSuffix = nexiSandboxTestCard.number.slice(-4);

const addCardSelector = '[data-slot="saved-card-add"]';
const savedCardSelector = '[data-slot="saved-card"]';
const removeCardSelector = '[data-slot="saved-card-remove"]';
const removeConfirmSelector = '[data-slot="saved-card-remove-confirm"]';
const noticeStatusSelector = '[data-slot="saved-card-notice"] [role="status"]';
const emptyStateSelector = '[data-slot="saved-cards-empty"]';
const savedCardsSettledSelector =
  '[data-slot="saved-card"], [data-slot="saved-cards-empty"], [data-slot="saved-cards-unavailable"]';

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

const removeSavedCardInUi = Effect.fn("E2E.removeSavedCardInUi")(function* ({
  session,
  timeoutMs,
}: {
  readonly session: E2EBrowserSession;
  readonly timeoutMs: number;
}) {
  yield* waitForReactHandler(
    session,
    `${savedCardSelector} ${removeCardSelector}`,
    "onClick",
    { timeoutMs }
  );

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

export const makeSavedPaymentCardCase = ({
  environment,
  runId,
}: {
  readonly environment: WorkspaceE2EEnvironment;
  readonly runId: WorkspaceE2ERunId;
}): WorkspaceE2ECase => {
  const config = getConfig(environment);
  const { timeouts } = config;
  const billingUrl = new URL(billingPath, config.baseUrl).href;
  const identities = makeWorkspaceE2ECaseIdentities({
    baseUrl: config.baseUrl,
    datasourceConfig: getDatasourceConfig(environment),
    displayName: () => "Workspace E2E Saved Card Customer",
    journalOwnerId: savedPaymentCardCaseId,
    runId,
    secret: resolveWorkspaceE2ESessionSigningSecret(environment),
  });

  return {
    checkoutStates: [],
    id: savedPaymentCardCaseId,
    timeoutMs: timeouts.savedPaymentCardCase,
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

      let seededAccount: WorkspaceE2ECaseLinkedAccount | undefined;
      let cardEnrollmentStarted = false;
      let cardRemoved = false;

      const body = Effect.gen(function* () {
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
            yield* session.use(
              "wait for empty saved cards state",
              async (page) => {
                await page
                  .locator(emptyStateSelector)
                  .filter({ visible: true })
                  .waitFor({
                    state: "visible",
                    timeout: timeouts.uiTransition,
                  });
              }
            );
            yield* waitForReactHandler(session, addCardSelector, "onClick", {
              timeoutMs: timeouts.uiTransition,
            });
          }),
          id: "open-account-billing",
          timeoutMs: timeouts.browserNavigation + timeouts.uiTransition,
        });

        const hostedPaymentPermit =
          yield* WorkspaceE2EHostedPaymentPermitService;
        yield* hostedPaymentPermit.withPermit(
          "saved-card-enrollment",
          runStep({
            execute: Effect.gen(function* () {
              cardEnrollmentStarted = true;
              yield* session.use(
                "start saved card enrollment",
                async (page) => {
                  const addButton = page
                    .locator(addCardSelector)
                    .filter({ visible: true });
                  await addButton.waitFor({
                    state: "visible",
                    timeout: timeouts.browserAction,
                  });
                  await addButton.click({ timeout: timeouts.browserAction });
                }
              );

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
                isReturnUrl: (url) =>
                  isSavedCardBillingUrl(url, config.baseUrl),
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
      });

      // Best-effort fail-fast cleanup: if enrollment started and UI removal
      // did not complete, open a separate browser session so the failing
      // session stays untouched for onFailure artifact capture, then remove
      // any saved card and wait for removal to settle before closing.
      return yield* body.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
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
                      )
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
                    await page
                      .locator(savedCardsSettledSelector)
                      .first()
                      .waitFor({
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
          }).pipe(Effect.timeoutOption(timeouts.cleanupAction))
        )
      );
    }),
  };
};
