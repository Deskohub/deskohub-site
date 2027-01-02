import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Browser, chromium, type Page } from "@playwright/test";
import { m } from "@/features/i18n";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { outcomeOf } from "@/shared/testing/promise-outcome.test-utils";
import { withdrawFromReservation } from "./contract-withdrawal";
import { makeWorkspaceE2EReservationHistoryUrls } from "./reservation-navigation";

const baseUrl = "https://workspace.example.test";
const reservationId = workspaceReservationIdSchema.make(crypto.randomUUID());
const urls = makeWorkspaceE2EReservationHistoryUrls(baseUrl, reservationId);
const locale = "en-US";

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;

beforeAll(async () => {
  if (chromiumAvailable) browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
});

type SiteOptions = {
  readonly offersWithdrawal?: boolean;
  /** The page keeps offering a withdrawal after one was recorded. */
  readonly offersSecondWithdrawal?: boolean;
  /** The site loses the withdrawal it gave a receipt for. */
  readonly forgetsWithdrawal?: boolean;
  readonly listsAsCancelled?: boolean;
};

const html = (body: string) => ({
  body: `<!doctype html><html><body>${body}</body></html>`,
  contentType: "text/html; charset=utf-8",
});

const withdrawalLinks =
  "<button hidden data-reservation-withdrawal-link>Withdraw</button><button data-reservation-withdrawal-link>Withdraw</button>";

/** The status page and the account, over one withdrawal the site records. */
const openSite = async ({
  offersWithdrawal = true,
  offersSecondWithdrawal = false,
  forgetsWithdrawal = false,
  listsAsCancelled = true,
}: SiteOptions = {}) => {
  let submissions = 0;
  const context = await requireBrowser().newContext();
  const page = await context.newPage();
  await page.route(`${baseUrl}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/withdraw") {
      submissions += 1;
      return route.fulfill({ status: 204 });
    }
    const withdrawn = submissions > 0 && !forgetsWithdrawal;
    if (pathname === urls.accountPath) {
      return route.fulfill(
        html(
          `<section data-account-reservation-group="past"><table><tr><td><span data-account-reservation-status="${listsAsCancelled ? "cancelled" : "confirmed"}">Status</span><a href="${urls.statusPath}">View</a></td></tr></table></section>`
        )
      );
    }
    return route.fulfill(
      html(
        withdrawn
          ? `<h1>${m.checkoutStatusWithdrawnTitle({}, { locale })}</h1>${offersSecondWithdrawal ? withdrawalLinks : ""}`
          : `<h1>Paid</h1><a id="checkout-status-access" href="#">Access</a>${offersWithdrawal ? withdrawalLinks : ""}${statementScript}`
      )
    );
  });
  return { page, submissions: () => submissions };
};

const statementScript = `<script>
  // The page becomes interactive a moment after it is shown.
  setTimeout(() => {
    for (const link of document.querySelectorAll("[data-reservation-withdrawal-link]"))
      link.addEventListener("click", () => {
        const dialog = document.createElement("div");
        dialog.setAttribute("role", "dialog");
        dialog.innerHTML = '<button id="withdrawal-confirm-submit">Confirm</button>';
        document.body.append(dialog);
        dialog.firstChild.addEventListener("click", async () => {
          await fetch("/withdraw", { method: "POST" });
          dialog.innerHTML = ${JSON.stringify(
            `<h2>${m.withdrawalReceivedTitle({}, { locale })}</h2><dl><dt>${m.withdrawalSubmittedAt({}, { locale })}</dt><dd>now</dd></dl>`
          )};
        });
        addEventListener("keydown", ({ key }) => key === "Escape" && location.reload());
      });
  }, 300);
</script>`;

const requireBrowser = () => {
  if (!browser) throw new Error("Chromium did not start");
  return browser;
};

const withdraw = async (
  page: Page,
  { expectsOffer = false }: { readonly expectsOffer?: boolean } = {}
) => {
  page.setDefaultTimeout(5000);
  try {
    return await withdrawFromReservation({
      baseUrl,
      expectsOffer,
      page,
      reservationId,
      uiTimeoutMs: 8000,
    });
  } finally {
    await page.context().close();
  }
};

describe.skipIf(!chromiumAvailable)(
  "Withdrawing on the paid reservation's page",
  () => {
    test("submits one withdrawal and finds it recorded on both pages", async () => {
      const site = await openSite();
      expect(await withdraw(site.page)).toBe("offered");
      expect(site.submissions()).toBe(1);
    });

    test("answers absent while the feature is off", async () => {
      const site = await openSite({ offersWithdrawal: false });
      expect(await withdraw(site.page)).toBe("absent");
      expect(site.submissions()).toBe(0);
    });

    test("fails when a released withdrawal isn't offered", async () => {
      const site = await openSite({ offersWithdrawal: false });
      expect(
        await outcomeOf(withdraw(site.page, { expectsOffer: true }))
      ).toThrow("open-statement");
    });

    test("fails when a second withdrawal is offered", async () => {
      const site = await openSite({ offersSecondWithdrawal: true });
      expect(await outcomeOf(withdraw(site.page))).toThrow("close-receipt");
    });

    test("fails when the withdrawal isn't recorded after its receipt", async () => {
      const site = await openSite({ forgetsWithdrawal: true });
      expect(await outcomeOf(withdraw(site.page))).toThrow("close-receipt");
    });

    test("fails when the account lists the reservation as still on", async () => {
      const site = await openSite({ listsAsCancelled: false });
      expect(await outcomeOf(withdraw(site.page))).toThrow("open-account");
    });
  }
);
