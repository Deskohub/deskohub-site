import "@/shared/polyfills/temporal";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { type Browser, chromium, type Page } from "@playwright/test";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import type { E2EBrowserSession } from "../browser-session";
import {
  type BrowserStepDriver,
  failedStepAnnotation,
  runBrowserStep,
} from "../case-runner.browser.test-utils";
import {
  assertFulfilledStatusPage,
  findFulfilledStatusPageProblem,
  findFulfillmentSupportLinkProblem,
  isFreshReservationFormSettled,
} from "./checkout";
import { makeTestE2EConfig } from "./e2e-fixtures.test-utils";
import {
  findTableInviteeRemovalControlProblem,
  hasReservationAccessCode,
  hasTeamTableStatusAttendees,
  hasUpcomingReservationAccess,
  selectWorkspaceE2ETableSeats,
} from "./table";

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let page: Page | undefined;

const pages = new Map<string, string>();
const requests: string[] = [];
const server = Bun.serve({
  fetch: (request) => {
    const { pathname } = new URL(request.url);
    requests.push(pathname);
    return new Response(pages.get(pathname) ?? "<!doctype html><body></body>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
  port: 0,
});

beforeAll(async () => {
  if (!chromiumAvailable) return;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
});

afterAll(async () => {
  await browser?.close();
  server.stop(true);
});

const requirePage = () => {
  if (!page) throw new Error("Chromium is not running");
  return page;
};

const requireBrowser = () => {
  if (!browser) throw new Error("Chromium is not running");
  return browser;
};

const statusCopy =
  "<p>Your reservation is confirmed. Your payment is complete and we've emailed you the secure access link.</p>";

test.skipIf(!chromiumAvailable)(
  "accepts only the canonical fulfilled checkout status page",
  async () => {
    const problemOn = async (
      body: string,
      reservationPeople?: {
        readonly count: number;
        readonly invitees: readonly string[];
      }
    ) => {
      await requirePage().setContent(body);
      return requirePage().evaluate(
        findFulfilledStatusPageProblem,
        reservationPeople
      );
    };

    expect(
      await problemOn(
        `<main>${statusCopy}</main><div role="dialog">Cookie settings</div>`
      )
    ).toBeNull();
    expect(
      await problemOn(
        `<main>${statusCopy}<div data-reservation-access=""></div></main>`
      )
    ).toBe("reservation access rendered on checkout status page");
    expect(await problemOn(`<div role="dialog">${statusCopy}</div>`)).toBe(
      "checkout status rendered in a reservation dialog"
    );
    expect(await problemOn("<main>Loading</main>")).toBe(
      "fulfilled checkout status copy not visible"
    );
    const invitee = testEmailAddress("office-status-attendee");
    const people = { count: 2, invitees: [invitee] };
    expect(
      await problemOn(
        `<main>${statusCopy}<div data-office-status-people><ul><li>You</li></ul></div></main>`,
        people
      )
    ).toBe("office attendee count does not match the booking");
    expect(
      await problemOn(
        `<main>${statusCopy}<div data-office-status-people><ul><li>You</li><li>Another guest</li></ul></div></main>`,
        people
      )
    ).toBe("office status is missing an expected invitee");
  }
);

test.skipIf(!chromiumAvailable)(
  "accepts only a support link for the order on the locale's contact page",
  async () => {
    const expected = { locale: "en-US", orderId: "order-id" };
    const problemOn = async (href: string, copy = true) => {
      await requirePage().setContent(
        `<p>${copy ? "We couldn't deliver your confirmation." : "Done."}</p>
        <a href="${href}">Send support request</a>`
      );
      return requirePage().evaluate(
        findFulfillmentSupportLinkProblem,
        expected
      );
    };
    const contact = "https://workspace.example.test/en-US/contact";

    expect(await problemOn(`${contact}?message=About+order-id`)).toBeNull();
    expect(await problemOn(`${contact}?message=About+order-id`, false)).toBe(
      "fulfillment failed status copy not visible"
    );
    expect(
      await problemOn(
        "https://workspace.example.test/cs-CZ/contact?message=order-id"
      )
    ).toBe("support contact link points at unexpected path");
    expect(await problemOn(`${contact}?message=Another+order`)).toBe(
      "support contact message missing order id"
    );
  }
);

test.skipIf(!chromiumAvailable)(
  "waits a second on the fresh reservation form and forgets it once the page leaves",
  async () => {
    const form = requirePage();
    await form.goto(new URL("/en-US/reservation/cowork", server.url).href);
    const startedAt = Date.now();
    await form.waitForFunction(
      isFreshReservationFormSettled,
      { reservationPath: "/en-US/reservation/cowork" },
      { timeout: 5000 }
    );
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1000);

    // Another path is not the fresh form, and resets the first sighting.
    expect(
      await form.evaluate(isFreshReservationFormSettled, {
        reservationPath: "/en-US/reservation/office",
      })
    ).toBe(false);
    expect(
      await form.evaluate(
        () => document.documentElement.dataset.checkoutRestartReadyAt
      )
    ).toBeUndefined();
  },
  15_000
);

// The status page the payment return left open: the checkout reads it in
// place, whichever whitespace the server and this process format it with.
const statusPath = "/en-US/reservation/status/order-id";
const statusPage = (extra = "") =>
  `<!doctype html><body><main>Your reservation is confirmed. Your payment is complete and we've emailed you the secure access link. Tuesday, August 25, 2026 10:00 AM – 2:00 PM CZK 0</main>${extra}</body>`;

const assertStatusPage = (
  { openSession }: BrowserStepDriver,
  office?: { readonly seats: number; readonly invitees?: readonly string[] }
) =>
  assertFulfilledStatusPage({
    checkoutRow: {
      amount_exponent: 2,
      amount_value: 0,
      currency: "CZK",
    },
    config: makeTestE2EConfig(server.url.origin),
    data: {
      locale: "en-US",
      ...(office
        ? { office: { seats: office.seats } }
        : { meetingRoom: { duration: { unit: "hour", amount: 4 } } }),
    },
    expectedReservationInvitees: office?.invitees,
    dotyposReservation: {
      reservedFrom: Temporal.Instant.from("2026-08-25T08:00:00Z"),
      reservedUntil: Temporal.Instant.from("2026-08-25T12:00:00Z"),
    },
    openSession,
    orderId: workspaceReservationIdSchema.make("order-id"),
  });

const openStatusPage = (extra: string) => {
  pages.set(statusPath, statusPage(extra));
  return (session: E2EBrowserSession) =>
    session.use("open the status page", async (statusTab) => {
      await statusTab.goto(
        new URL(`${statusPath}?outcome=success`, server.url).href
      );
    });
};

test.skipIf(!chromiumAvailable)(
  "validates the fulfilled status page in place across whitespace variants",
  async () => {
    const before = requests.length;
    const result = await runBrowserStep({
      browser: requireBrowser(),
      drive: assertStatusPage,
      prepare: openStatusPage(""),
    });

    expect(result.succeeded).toBe(true);
    expect(result.annotations).toEqual([]);
    // Only the step's own page load: the check never reloads or navigates.
    expect(requests.slice(before)).toEqual([statusPath]);
  },
  60_000
);

test.skipIf(!chromiumAvailable)(
  "validates office attendee lists and legacy seat counts on the fulfilled page",
  async () => {
    const invitee = testEmailAddress("office-status-attendee");
    const named = await runBrowserStep({
      browser: requireBrowser(),
      drive: (driver) =>
        assertStatusPage(driver, { seats: 2, invitees: [invitee] }),
      prepare: openStatusPage(
        `<p>Private office</p><h2>Who is coming</h2><div data-office-status-people><ul><li>You</li><li><span>${invitee}</span></li></ul></div>`
      ),
    });
    const legacy = await runBrowserStep({
      browser: requireBrowser(),
      drive: (driver) => assertStatusPage(driver, { seats: 2 }),
      prepare: openStatusPage(
        "<p>Private office</p><dl><dt>Seats</dt><dd>2</dd></dl>"
      ),
    });

    expect(named.succeeded).toBe(true);
    expect(legacy.succeeded).toBe(true);
  },
  60_000
);

test.skipIf(!chromiumAvailable)(
  "fails the status step with the page check's problem",
  async () => {
    const result = await runBrowserStep({
      browser: requireBrowser(),
      drive: assertStatusPage,
      prepare: openStatusPage(
        '<div role="dialog">Your reservation is confirmed.</div>'
      ),
    });

    expect(result.annotations).toEqual(failedStepAnnotation("error"));
    expect(result.failures).toEqual([
      {
        message:
          "assert fulfilled checkout status page failed: checkout status rendered in a reservation dialog",
        timeout: false,
      },
    ]);
  },
  60_000
);

test("selects Team Table E2E seat size preferring 4 seats and falling back to largest >= 2", () => {
  expect(selectWorkspaceE2ETableSeats([2, 4, 6])).toBe(4);
  expect(selectWorkspaceE2ETableSeats([2])).toBe(2);
  expect(selectWorkspaceE2ETableSeats([2, 6])).toBe(6);
  expect(() => selectWorkspaceE2ETableSeats([1])).toThrow(
    "No Team Table with at least 2 seats"
  );
});

test.skipIf(!chromiumAvailable)(
  "checks Team Table status attendees, add-only invariant, and access code",
  async () => {
    const firstInvitee = testEmailAddress("table-status-first");
    const addedInvitee = testEmailAddress("table-status-added");

    await requirePage().setContent(
      `<main>
        <div data-office-status-people>
          <ul>
            <li><span>You</span></li>
            <li><span>${firstInvitee}</span><button type="button">Resend invitation</button></li>
            <li><span>${addedInvitee}</span></li>
          </ul>
        </div>
        <section data-reservation-access=""><output data-reservation-access-code="">123456</output></section>
      </main>`
    );
    expect(
      await requirePage().evaluate(findTableInviteeRemovalControlProblem)
    ).toBeNull();
    expect(
      await requirePage().evaluate(hasTeamTableStatusAttendees, {
        count: 3,
        invitees: [firstInvitee, addedInvitee],
      })
    ).toBe(true);
    expect(await requirePage().evaluate(hasReservationAccessCode)).toBe(true);
    expect(await requirePage().evaluate(hasUpcomingReservationAccess)).toBe(
      false
    );

    await requirePage().setContent(
      '<section data-reservation-access=""><p data-reservation-access-upcoming="">Later</p></section>'
    );
    expect(await requirePage().evaluate(hasReservationAccessCode)).toBe(false);
    expect(await requirePage().evaluate(hasUpcomingReservationAccess)).toBe(
      true
    );

    await requirePage().setContent(
      `<div data-office-status-people><ul><li><span>${firstInvitee}</span><button type="button">Remove</button></li></ul></div>`
    );
    expect(
      await requirePage().evaluate(findTableInviteeRemovalControlProblem)
    ).toBe("Team Table status rendered an unexpected invitee removal control");
  }
);
