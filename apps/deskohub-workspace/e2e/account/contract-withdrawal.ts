import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { type Locale, m } from "@/features/i18n";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { workspaceE2EError } from "../errors";
import { workspaceE2ETimeouts } from "../timeouts";
import {
  makeWorkspaceE2EReservationHistoryUrls,
  pageReservationLink,
} from "./reservation-navigation";

const locale = "en-US" satisfies Locale;

/**
 * Withdraws the signed-in customer from their paid reservation on its page.
 * The dialog shows the receipt once. From then on the page, a reload of it and
 * the account show the recorded withdrawal and offer no second one.
 *
 * Answers `absent` when the page offers no withdrawal and `expectsOffer` is
 * false: the preview then has the feature off.
 */
export const withdrawFromReservation = async ({
  baseUrl,
  expectsOffer,
  page,
  reservationId,
  uiTimeoutMs = workspaceE2ETimeouts.uiTransition,
}: {
  readonly baseUrl: string;
  readonly expectsOffer: boolean;
  readonly page: Page;
  readonly reservationId: WorkspaceReservationId;
  readonly uiTimeoutMs?: number;
}): Promise<"offered" | "absent"> => {
  const { accountUrl, statusPath, statusUrl } =
    makeWorkspaceE2EReservationHistoryUrls(baseUrl, reservationId);
  const load = (url: string) =>
    page.goto(url, {
      timeout: workspaceE2ETimeouts.browserNavigation,
      waitUntil: "load",
    });

  const dialog = page.getByRole("dialog");
  const withdrawalLinks = page.locator("[data-reservation-withdrawal-link]");
  // The page holds one link for phones and one for wider screens.
  const withdrawalLink = withdrawalLinks.filter({ visible: true });
  const expectRecorded = async () => {
    await expect(
      page.getByRole("heading", {
        exact: true,
        level: 1,
        name: m.checkoutStatusWithdrawnTitle({}, { locale }),
      })
    ).toBeVisible({ timeout: uiTimeoutMs });
    await expect(dialog).toHaveCount(0, { timeout: uiTimeoutMs });
    await expect(withdrawalLinks).toHaveCount(0, { timeout: uiTimeoutMs });
  };

  const offered = await atStage("open-reservation", async () => {
    await load(statusUrl);
    // The offer renders together with the delivered reservation's actions.
    await expect(page.locator("#checkout-status-access")).toBeVisible({
      timeout: uiTimeoutMs,
    });
    return (await withdrawalLink.count()) > 0;
  });
  if (!offered && !expectsOffer) return "absent";

  await atStage("open-statement", () =>
    openDialog(withdrawalLink, dialog, uiTimeoutMs)
  );
  await atStage("confirm-statement", () =>
    dialog.locator("#withdrawal-confirm-submit").click({ timeout: uiTimeoutMs })
  );
  await atStage("read-receipt", async () => {
    await expect(
      dialog.getByText(m.withdrawalSubmittedAt({}, { locale }), { exact: true })
    ).toHaveCount(1, { timeout: workspaceE2ETimeouts.providerTransition });
    await expect(
      dialog.getByRole("heading", {
        exact: true,
        name: m.withdrawalReceivedTitle({}, { locale }),
      })
    ).toHaveCount(1);
  });
  await atStage("close-receipt", async () => {
    await page.keyboard.press("Escape");
    await expectRecorded();
  });
  await atStage("reload-reservation", async () => {
    await load(statusUrl);
    await expectRecorded();
  });
  await atStage("open-account", async () => {
    await load(accountUrl);
    const pastReservation = page
      .locator('[data-account-reservation-group="past"] tr')
      .filter({ has: pageReservationLink(page, statusPath) });
    await expect(
      pastReservation.locator('[data-account-reservation-status="cancelled"]')
    ).toHaveCount(1, { timeout: uiTimeoutMs });
    await expect(withdrawalLinks).toHaveCount(0, { timeout: uiTimeoutMs });
  });
  return "offered";
};

type WithdrawalStage =
  | "open-reservation"
  | "open-statement"
  | "confirm-statement"
  | "read-receipt"
  | "close-receipt"
  | "reload-reservation"
  | "open-account";

/** Names the failed stage without the page's text, which shows the customer. */
const atStage = async <A>(
  stage: WithdrawalStage,
  operation: () => Promise<A>
): Promise<A> => {
  try {
    return await operation();
  } catch {
    throw workspaceE2EError(
      `Withdrawing from the paid reservation failed at ${stage}`,
      { operation: `withdraw from paid reservation at ${stage}` }
    );
  }
};

/** A click before the page is interactive is lost, so it is repeated. */
const openDialog = (link: Locator, dialog: Locator, timeout: number) =>
  expect(async () => {
    if (!(await dialog.isVisible())) await link.click({ timeout: 5000 });
    await expect(dialog).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout });
