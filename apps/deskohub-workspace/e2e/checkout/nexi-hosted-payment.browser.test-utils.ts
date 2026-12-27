import type { Page } from "@playwright/test";
import { Effect } from "effect";
import type { BrowserStepDriver } from "../case-runner.browser.test-utils";
import { workspaceE2ETimeouts } from "../timeouts";
import { makeCoworkCheckoutData } from "./data";
import {
  completeNexiHostedPayment,
  type NexiChallengeOutcome,
} from "./nexi-hosted-payment";
import { nexiSandboxTestCard } from "./nexi-sandbox-test-card";
import type { HostedPaymentPage } from "./payment";

export type HostedScenario = {
  readonly savedCard?: true;
  readonly savedCardCvv?: boolean;
  readonly fallback?: boolean;
  readonly continueOutcome?: "reject" | "error" | "failure" | "stall";
  readonly directReturn?: boolean;
  readonly snapshotGap?: boolean;
  readonly rejectionBaseline?: boolean;
  readonly returnActivation?: "navigate-and-reject" | "reject";
  readonly popup?: boolean;
  readonly keepPopup?: boolean;
  readonly disabledChallenge?: boolean;
  /** Where the challenge leaves the customer, on a page without controls. */
  readonly stuckAfterChallenge?:
    | "nexi-page"
    | "notify-500"
    | "notify-400"
    | "own-page";
  /** When Nexi answers one of its page's calls with a 503. */
  readonly serverError?: "before-payment" | "during-payment";
  /** Pushes >500 requests during the payment so earlier session entries leave the cap. */
  readonly evictPriorRequests?: boolean;
  /** Fires a Nexi 503 followed by >500 request-log entries between two polls. */
  readonly evictAfterServerError?: boolean;
  /** Fires a Nexi 503 on a separate tab in the same browser context during payment. */
  readonly otherTabServerError?: boolean;
  /** Starts a Nexi 503 request before payment begins and delivers its response during it. */
  readonly prePaymentInFlightServerError?: boolean;
  /** Opens a popup during payment that answers 503 on a Nexi host. */
  readonly popupServerError?: boolean;
  /** Delays one hosted card-field iframe HTML response while sibling frames postMessage it. */
  readonly slowCardField?: {
    readonly disabled?: boolean;
    readonly empty?: boolean;
    readonly field: "expiration_date" | "security_code";
  };
  /** What happens when the driver activates the Pay button. */
  readonly payOutcome?:
    | "finalize-503"
    | "finalize-400"
    | "finalize-503-then-200"
    | "stall-no-request"
    | "stall-unrelated-503";
  /** Simulates a Nexi card-form field_settings response and missing iframe input. */
  readonly cardFieldFault?: {
    readonly field: "cardholder_email" | "cardholder_name";
    readonly omitInput: boolean;
    readonly status?: number;
    readonly timing?: "before-payment" | "during-payment";
  };
  /** Simulates a Nexi card-form setup call (such as BROWSER_DATA) failing before fields enable. */
  readonly formSetupFault?: {
    readonly disableFields?: boolean;
    readonly path?: string;
    readonly status: number;
    readonly then200?: boolean;
    readonly timing?: "before-payment" | "during-payment";
  };
  /** Renders the Continue button disabled, as Nexi does while the form is incomplete. */
  readonly continueDisabled?: boolean;
};

type HostedState = {
  readonly options: HostedScenario;
  readonly actions: string[];
  readonly authorizationActions: string[][];
  readonly fields: Map<
    string,
    { nonempty: boolean; typed: boolean; correct: boolean }
  >;
  gaps: number;
  slow503Started?: () => void;
  slow503Release?: Promise<void>;
  releaseSlow503?: () => void;
};

const ownBrokenReturnUrl =
  "https://workspace.example.test/en-US/checkout/pay/return/synthetic";

const fieldNames = [
  ["card_number", "Card number"],
  ["expiration_date", "Expiration date"],
  ["security_code", "CVV"],
  ["cardholder_name", "First Name"],
  ["cardholder_email", "Email"],
] as const;
const checkoutData = makeCoworkCheckoutData(
  "https://workspace.example.test",
  "2099-09-01",
  "nexi-driver"
);
const expectedFields = {
  card_number: nexiSandboxTestCard.number,
  expiration_date: nexiSandboxTestCard.expiry,
  security_code: nexiSandboxTestCard.cvv,
  cardholder_name: checkoutData.name,
  cardholder_email: checkoutData.email,
};
const states = new Map<string, HostedState>();
const hostedOrigin = "https://xpay.nexigroup.com";
const html = (body: string) =>
  new Response(`<!doctype html><html><body>${body}</body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

// The server records only state and event kinds, never field contents.
export const hostedPaymentServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const id = url.searchParams.get("scenario") ?? "";
    const state = states.get(id);
    if (!state) return new Response(null, { status: 404 });
    const query = `?scenario=${id}`;
    if (url.pathname === "/event") {
      state.actions.push(url.searchParams.get("action") ?? "unknown");
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/field-state") {
      state.fields.set(url.searchParams.get("field") ?? "", {
        nonempty: url.searchParams.get("nonempty") === "true",
        typed: url.searchParams.get("typed") === "true",
        correct: url.searchParams.get("correct") === "true",
      });
      if (url.searchParams.get("field") === "card_number") {
        state.releaseSlow503?.();
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/noise") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/monetaweb/3ds2/notify") {
      const status =
        state.options.stuckAfterChallenge === "notify-400" ? 400 : 500;
      return new Response(
        "<!doctype html><html><head><title>Errore</title></head><body><p>Provider error</p></body></html>",
        {
          status,
          headers: { "content-type": "text/html; charset=utf-8" },
        }
      );
    }
    if (url.pathname === "/fe/build/text/BROWSER_DATA") {
      const attempt = Number(url.searchParams.get("attempt") ?? "1");
      const fault = state.options.formSetupFault;
      const status =
        fault?.then200 && attempt >= 2 ? 200 : (fault?.status ?? 200);
      return new Response("{}", {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/fe/build/text") {
      return new Response("{}", {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/fe/build/state") {
      return new Response("{}", {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/fe/build/slow-state") {
      state.slow503Started?.();
      await state.slow503Release;
      return new Response("{}", {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/fe/build/finalize_payment") {
      const attempt = Number(url.searchParams.get("attempt") ?? "1");
      let status = 503;
      if (state.options.payOutcome === "finalize-400") status = 400;
      else if (
        state.options.payOutcome === "finalize-503-then-200" &&
        attempt >= 2
      )
        status = 200;
      return new Response("{}", {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/hpp/nexi/popup-503") {
      return new Response("<h1>Provider error</h1>", {
        status: 503,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname.startsWith("/fe/build/field_settings/")) {
      const fault = state.options.cardFieldFault;
      const requestedId = url.pathname.split("/").at(-1);
      const status =
        fault && requestedId === fault.field.toUpperCase() && fault.status
          ? fault.status
          : 200;
      return new Response("{}", {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/field") {
      const entry = fieldNames.find(
        ([key]) => key === url.searchParams.get("field")
      );
      if (!entry) return new Response(null, { status: 404 });
      const [field, label] = entry;
      const slowField = state.options.slowCardField;
      if (slowField?.field === field) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (slowField.empty) return html('<div id="root"></div>');
        return html(
          `<div id="root"><input aria-label="${label}" ${slowField.disabled ? "disabled" : ""}></div><script>
            const input = document.querySelector('input');
            let typed = false;
            input.addEventListener('keydown', () => { typed = true; });
            input.addEventListener('input', () => {
              fetch('/field-state${query}&field=${field}&nonempty=' + Boolean(input.value.trim()) + '&typed=' + typed + '&correct=' + (input.value === ${JSON.stringify(expectedFields[field])}), {method:'POST'});
            });
          </script>`
        );
      }
      const fault = state.options.cardFieldFault;
      const isFaultedField = fault?.field === field;
      const fetchSettings =
        isFaultedField &&
        fault.status !== undefined &&
        fault.timing !== "before-payment"
          ? `fetch('/fe/build/field_settings/${field.toUpperCase()}${query}&lang=0');`
          : "";
      if (isFaultedField && fault.omitInput) {
        return html(`<script>${fetchSettings}</script>`);
      }
      const siblingPing =
        slowField && field === "card_number"
          ? `for (let i = 0; i < window.parent.frames.length; i += 1) {
              if (window.parent.frames[i] !== window.frames) {
                window.parent.frames[i].postMessage({ origin: 'CARD_NUMBER', getstate: true }, location.origin);
              }
            }`
          : "";
      const fieldDisabled = state.options.formSetupFault?.disableFields
        ? " disabled"
        : "";
      return html(`<input aria-label="${label}"${fieldDisabled}><script>
        ${fetchSettings}
        ${siblingPing}
        const input = document.querySelector('input');
        let typed = false;
        input.addEventListener('keydown', () => { typed = true; });
        input.addEventListener('input', () => {
          if (${state.options.fallback === true && field === "card_number"} && !typed) input.value = '';
          fetch('/field-state${query}&field=${field}&nonempty=' + Boolean(input.value.trim()) + '&typed=' + typed + '&correct=' + (input.value === ${JSON.stringify(expectedFields[field])}), {method:'POST'});
        });
      </script>`);
    }
    if (url.pathname.startsWith("/reservation/status/")) {
      return html(
        `<main data-status>Returned</main>${state.options.popup && !state.options.keepPopup && !url.searchParams.has("checkout") ? "<script>setTimeout(() => window.close(), 500)</script>" : ""}`
      );
    }
    if (url.pathname === "/checkout") {
      return html(
        `<a id="open" target="_blank" href="${hostedOrigin}/hpp/nexi/card${query}">Open hosted payment</a>`
      );
    }
    if (url.pathname === "/gap") {
      state.gaps += 1;
      return html(
        `<script>setTimeout(() => location.href='/hpp/nexi/challenge${query}', 1400)</script>`
      );
    }
    const frameMarkup = fieldNames
      .map(
        ([field]) =>
          `<iframe title="${field}" src="/field${query}&field=${field}"></iframe>`
      )
      .join("");
    const savedCardCvvFrame = state.options.savedCardCvv
      ? `<iframe title="security_code" src="/field${query}&field=security_code"></iframe>`
      : "";
    const view = url.pathname.split("/").at(-1);
    const heading =
      new Map([
        ["error", "<h1>Payment error</h1>"],
        ["failure", "<h1>OPS! Something went wrong</h1>"],
      ]).get(view ?? "") ?? "";
    const views = new Map([
      [
        "card",
        `${frameMarkup}<button data-action="continue" ${state.options.continueDisabled ? "disabled" : ""}>Continue</button>`,
      ],
      [
        "saved",
        `<h1>Visa ending in 5006</h1>${savedCardCvvFrame}<button data-action="${state.options.savedCardCvv ? "continue" : "pay"}">${state.options.savedCardCvv ? "Continue" : "Pay"}</button>`,
      ],
      ["pay", '<button data-action="pay">Pay</button>'],
      ["stuck", "<p>Please wait</p>"],
      [
        "challenge",
        `<button data-action="challenge" ${state.options.disabledChallenge ? "disabled" : ""}>Authentication successful</button><button data-action="challenge_failure" ${state.options.disabledChallenge ? "disabled" : ""}>Authentication failed</button>`,
      ],
    ]);
    const content =
      views.get(view ?? "") ??
      `${heading}<button data-action="return" ${state.options.returnActivation ? 'data-reject="true"' : ""}>Back to the shop</button>`;
    const afterChallengeUrl =
      new Map<HostedScenario["stuckAfterChallenge"], string>([
        ["own-page", ownBrokenReturnUrl],
        ["notify-500", `/monetaweb/3ds2/notify${query}`],
        ["notify-400", `/monetaweb/3ds2/notify${query}`],
      ]).get(state.options.stuckAfterChallenge) ?? `/hpp/nexi/stuck${query}`;
    const formSetupScript =
      view === "card" &&
      state.options.formSetupFault &&
      state.options.formSetupFault.timing !== "before-payment"
        ? `fetch(${JSON.stringify(`${state.options.formSetupFault.path ?? "/fe/build/text/BROWSER_DATA"}${query}&attempt=1`)}, {method:'POST'})${
            state.options.formSetupFault.then200
              ? `.then(() => fetch(${JSON.stringify(`${state.options.formSetupFault.path ?? "/fe/build/text/BROWSER_DATA"}${query}&attempt=2`)}, {method:'POST'}))`
              : ""
          };`
        : "";
    return html(`${content}<script>
      ${formSetupScript}
      const floodRequests = async () => {
        for (let batch = 0; batch < 13; batch += 1) {
          await Promise.all(
            Array.from({ length: 20 }, (_, index) =>
              fetch('/noise${query}&n=' + (batch * 20 + index))
            )
          );
        }
      };
      document.addEventListener('click', async event => {
        const action = event.target.dataset.action;
        if (!action) return;
        await fetch('/event${query}&action=' + action, {method:'POST'});
        if (action === 'continue') {
          if (window.__slow503Done) await window.__slow503Done;
          const outcome = ${JSON.stringify(state.options.continueOutcome ?? "pay")};
          if (outcome === 'reject') {
            if (${state.options.evictPriorRequests === true}) await floodRequests();
            await fetch('/fe/build/text${query}', {method:'POST'});
            document.querySelector('button').disabled = true;
            for (const frame of document.querySelectorAll('iframe')) frame.contentDocument.querySelector('input').disabled = true;
            return;
          }
          if (outcome === 'stall') {
            if (${state.options.evictPriorRequests === true}) await floodRequests();
            return;
          }
          location.href = '/hpp/nexi/' + outcome + '${query}';
        } else if (action === 'pay') {
          const payOutcome = ${JSON.stringify(state.options.payOutcome ?? null)};
          if (payOutcome === 'finalize-503' || payOutcome === 'finalize-400') {
            await fetch('/fe/build/finalize_payment${query}&attempt=1', {method:'POST'});
            return;
          }
          if (payOutcome === 'finalize-503-then-200') {
            await fetch('/fe/build/finalize_payment${query}&attempt=1', {method:'POST'});
            await fetch('/fe/build/finalize_payment${query}&attempt=2', {method:'POST'});
            return;
          }
          if (payOutcome === 'stall-no-request') {
            return;
          }
          if (payOutcome === 'stall-unrelated-503') {
            await fetch('/fe/build/state${query}');
            return;
          }
          if (${state.options.evictPriorRequests === true}) await floodRequests();
          if (${state.options.serverError === "during-payment"}) await fetch('/fe/build/state${query}');
          location.href = '${state.options.snapshotGap ? "/gap" : "/hpp/nexi/challenge"}${query}';
        } else if (action === 'challenge_failure') {
          location.href = '/hpp/nexi/error${query}';
        } else if (${state.options.stuckAfterChallenge !== undefined}) {
          location.href = ${JSON.stringify(afterChallengeUrl)};
        } else if (action === 'challenge' && !${state.options.directReturn === true}) {
          location.href = '/hpp/nexi/return${query}';
        } else if (${state.options.returnActivation !== "reject"}) {
          location.href = '/reservation/status/synthetic${query}';
        }
      });
    </script>`);
  },
});

export const prepareHostedPayment = (id: string, options: HostedScenario) => {
  const state: HostedState = {
    actions: [],
    authorizationActions: [],
    fields: new Map(),
    gaps: 0,
    options,
  };
  states.set(id, state);
  let hostedPaymentPage: HostedPaymentPage | undefined;
  let backgroundPage: Page | undefined;
  let restoreKeyboard: (() => void) | undefined;
  const query = `?scenario=${id}`;
  let slow503StartedPromise: Promise<void> | undefined;
  if (options.prePaymentInFlightServerError) {
    slow503StartedPromise = new Promise<void>((resolve) => {
      state.slow503Started = resolve;
    });
    state.slow503Release = new Promise<void>((resolve) => {
      state.releaseSlow503 = resolve;
    });
  }
  const prepare = (session: BrowserStepDriver["session"]) =>
    session
      .use("prepare synthetic hosted payment", async (checkoutPage) => {
        const context = checkoutPage.context();
        await context.route(`${hostedOrigin}/**`, async (route) => {
          const source = new URL(route.request().url());
          const response = await fetch(
            new URL(source.pathname + source.search, hostedPaymentServer.url),
            {
              method: route.request().method(),
            }
          );
          await route.fulfill({
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: await response.text(),
          });
        });
        await context.route(ownBrokenReturnUrl, (route) =>
          route.fulfill({
            body: "<h1>Internal Server Error</h1>",
            contentType: "text/html",
            status: 500,
          })
        );
        const checkoutPageUrl = `${hostedOrigin}/checkout${query}`;
        let page: Page = checkoutPage;
        if (
          options.cardFieldFault?.timing === "before-payment" &&
          options.cardFieldFault.status !== undefined
        ) {
          const fieldId = options.cardFieldFault.field.toUpperCase();
          await page.goto(`${hostedOrigin}/hpp/nexi/previous${query}`);
          await page.evaluate(
            async ({ fieldId, query }) => {
              const response = await fetch(
                `/fe/build/field_settings/${fieldId}${query}&lang=0`
              );
              await response.text();
            },
            { fieldId, query }
          );
        }
        if (options.formSetupFault?.timing === "before-payment") {
          const setupPath =
            options.formSetupFault.path ?? "/fe/build/text/BROWSER_DATA";
          await page.goto(`${hostedOrigin}/hpp/nexi/previous${query}`);
          await page.evaluate(
            async ({ query, setupPath }) => {
              const response = await fetch(`${setupPath}${query}&attempt=1`, {
                method: "POST",
              });
              await response.text();
            },
            { query, setupPath }
          );
        }
        if (options.popup) {
          await checkoutPage.goto(checkoutPageUrl);
          const opened = context.waitForEvent("page", { timeout: 10_000 });
          await checkoutPage.locator("#open").click({ timeout: 10_000 });
          page = await opened;
          await page.waitForLoadState("load", { timeout: 10_000 });
          await checkoutPage.goto(
            `${hostedOrigin}/reservation/status/synthetic${query}&checkout=true`
          );
        } else {
          await page.goto(
            `${hostedOrigin}/hpp/nexi/${options.savedCard ? "saved" : "card"}${query}`,
            options.slowCardField
              ? { waitUntil: "domcontentloaded" }
              : undefined
          );
        }
        if (options.otherTabServerError) {
          backgroundPage = await context.newPage();
          await backgroundPage.goto(`${hostedOrigin}/hpp/nexi/stuck${query}`);
        }
        const omittedField = options.cardFieldFault?.omitInput
          ? options.cardFieldFault.field
          : undefined;
        const slowField = options.slowCardField?.field;
        if (slowField) {
          await page
            .locator('iframe[title="card_number"]')
            .contentFrame()
            .locator("input")
            .waitFor({ state: "visible", timeout: 10_000 });
        } else {
          for (const frame of page.frames().slice(1)) {
            if (
              omittedField &&
              new URL(frame.url()).searchParams.get("field") === omittedField
            )
              continue;
            await frame
              .locator("input")
              .waitFor({ state: "visible", timeout: 10_000 });
          }
        }
        if (
          (options.cardFieldFault?.status !== undefined &&
            options.cardFieldFault.timing !== "before-payment") ||
          (options.formSetupFault !== undefined &&
            options.formSetupFault.timing !== "before-payment")
        ) {
          // Ensure the card-form setup response has settled before the driver polls.
          await page.waitForLoadState("networkidle", { timeout: 10_000 });
        }
        if (options.rejectionBaseline) {
          const response = page.waitForResponse(
            (response) => response.url().includes("/fe/build/text"),
            { timeout: 10_000 }
          );
          await page.evaluate(async (query) => {
            await fetch(`/fe/build/text${query}`, { method: "POST" });
          }, query);
          await response;
          // A real completed response enters the session log before the driver baselines it.
          await page.waitForLoadState("load");
        }
        if (options.serverError === "before-payment") {
          await page.evaluate(async (query) => {
            const response = await fetch(`/fe/build/state${query}`);
            await response.text();
          }, query);
        }
        if (options.prePaymentInFlightServerError) {
          await page.evaluate((query) => {
            const done = fetch(`/fe/build/slow-state${query}`).then((r) =>
              r.text()
            );
            Reflect.set(window, "__slow503Done", done);
          }, query);
          await slow503StartedPromise;
        }
        if (options.returnActivation) {
          // Inject a transport error after the real keyboard activation, on the
          // native Playwright object the session drives.
          const original = page.keyboard.press.bind(page.keyboard);
          page.keyboard.press = async (...args) => {
            const reject = await page.evaluate(() =>
              document.activeElement?.hasAttribute("data-reject")
            );
            await original(...args);
            if (reject) {
              if (options.returnActivation === "navigate-and-reject") {
                await page.waitForURL(/\/reservation\/status\//, {
                  timeout: 10_000,
                });
              }
              throw new Error("Synthetic activation transport error");
            }
          };
          restoreKeyboard = () => {
            page.keyboard.press = original;
          };
        }
        hostedPaymentPage = {
          checkoutPage,
          checkoutPageUrl,
          page,
          provider: "nexi",
          url: page.url(),
        };
      })
      .pipe(
        Effect.andThen(
          Effect.suspend(() =>
            options.otherTabServerError && hostedPaymentPage
              ? session.activate(hostedPaymentPage.page)
              : Effect.void
          )
        )
      );
  return {
    state,
    prepare,
    restore: () => {
      state.releaseSlow503?.();
      restoreKeyboard?.();
      states.delete(id);
    },
    payment: (
      driver: BrowserStepDriver,
      options: {
        challengeOutcome?: NexiChallengeOutcome;
        beforeAuthorization?: () => void;
        providerTransition?: number;
      } = {}
    ) =>
      completeNexiHostedPayment({
        data: state.options.savedCard
          ? { ...checkoutData, savedCard: true }
          : checkoutData,
        hostedPaymentPage,
        challengeOutcome: options.challengeOutcome,
        beforeAuthorization: Effect.gen(function* () {
          state.authorizationActions.push([...state.actions]);
          options.beforeAuthorization?.();
          if (state.options.evictAfterServerError && hostedPaymentPage) {
            yield* driver.session.use("trigger 503 and evict log", async () => {
              await hostedPaymentPage?.page.evaluate(async (query) => {
                await fetch(`/fe/build/state${query}`);
                for (let batch = 0; batch < 13; batch += 1) {
                  await Promise.all(
                    Array.from({ length: 20 }, (_, index) =>
                      fetch(`/noise${query}&e=${batch * 20 + index}`)
                    )
                  );
                }
              }, query);
            });
          }
          if (state.options.otherTabServerError && backgroundPage) {
            const tab = backgroundPage;
            yield* driver.session.use(
              "trigger 503 on another tab",
              async () => {
                await tab.evaluate(async (query) => {
                  const response = await fetch(`/fe/build/state${query}`);
                  await response.text();
                }, query);
              }
            );
          }
          if (state.options.popupServerError && hostedPaymentPage) {
            const paymentTab = hostedPaymentPage.page;
            yield* driver.session.use(
              "open popup returning 503 during payment",
              async () => {
                const popupPromise = paymentTab.waitForEvent("popup", {
                  timeout: 10_000,
                });
                const url = `${hostedOrigin}/hpp/nexi/popup-503${query}`;
                await paymentTab.evaluate((target) => {
                  window.open(target, "_blank");
                }, url);
                const popup = await popupPromise;
                // Chrome can report the initial blank document as loaded.
                // Closing it then aborts the very 503 the test must observe.
                await popup.waitForURL(url, {
                  timeout: 10_000,
                  waitUntil: "domcontentloaded",
                });
                await popup.close();
                await paymentTab.bringToFront();
              }
            );
          }
        }),
        session: driver.session,
        timeouts: {
          ...workspaceE2ETimeouts,
          providerTransition: options.providerTransition ?? 30_000,
        },
      }),
  };
};
