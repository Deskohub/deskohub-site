import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Browser, chromium } from "@playwright/test";
import { Effect } from "effect";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import {
  failedStepAnnotation,
  runBrowserStep,
} from "../case-runner.browser.test-utils";
import {
  type HostedScenario,
  hostedPaymentServer,
  prepareHostedPayment,
} from "./nexi-hosted-payment.browser.test-utils";

const chromiumAvailable = await playwrightChromiumAvailable();
const browserTest = test.skipIf(!chromiumAvailable);
let browser: Browser | undefined;
beforeAll(async () => {
  if (chromiumAvailable) browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  hostedPaymentServer.stop(true);
});

const exercise = async (
  id: string,
  scenario: HostedScenario = {},
  options: Parameters<
    ReturnType<typeof prepareHostedPayment>["payment"]
  >[1] = {},
  stepTimeoutMs = 40_000,
  afterStep?: Parameters<typeof runBrowserStep>[0]["afterStep"]
) => {
  if (!browser) throw new Error("Chromium is not running");
  const fixture = prepareHostedPayment(id, scenario);
  const startedAt = Date.now();
  try {
    const result = await runBrowserStep({
      afterStep,
      browser,
      drive: (driver) => fixture.payment(driver, options),
      prepare: fixture.prepare,
      stepTimeoutMs,
    });
    return {
      ...result,
      state: fixture.state,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    fixture.restore();
  }
};

type Result = Awaited<ReturnType<typeof exercise>>;
const expectSuccess = (result: Result) => {
  expect(result.succeeded).toBe(true);
  expect(result.annotations).toEqual([]);
  expect(result.failures).toEqual([]);
  expect(result.steps).toContainEqual(
    expect.objectContaining({ outcome: "passed", stepId: "drive-browser-step" })
  );
};
const expectFailure = (
  result: Result,
  diagnosticCode?: string,
  timeout = false,
  failureSource: "operation" | "step" = "operation"
) => {
  expect(result.succeeded).toBe(false);
  expect(result.annotations).toEqual(
    failedStepAnnotation(timeout ? "timeout" : "error").map((annotation) => ({
      ...annotation,
      ...(diagnosticCode ? { diagnosticCode } : {}),
    }))
  );
  expect(result.steps).toContainEqual(
    expect.objectContaining({
      failureKind: timeout ? "timeout" : "error",
      outcome: timeout ? "timed_out" : "failed",
    })
  );
  expect(result.failures.map(({ timeout }) => timeout)).toEqual(
    failureSource === "step" ? [] : [timeout]
  );
};
const actions = ["continue", "pay", "challenge", "return"];

for (const withCvv of [false, true]) {
  browserTest(
    withCvv
      ? "pays with a saved card after asking only for its CVV"
      : "pays with a saved card without entering card data",
    async () => {
      const result = await exercise(withCvv ? "saved-card-cvv" : "saved-card", {
        savedCard: true,
        savedCardCvv: withCvv,
      });
      expectSuccess(result);
      expect([...result.state.fields.keys()].sort()).toEqual(
        withCvv ? ["security_code"] : []
      );
      if (withCvv) {
        expect(result.state.fields.get("security_code")).toEqual({
          nonempty: true,
          typed: false,
          correct: true,
        });
      }
      expect(result.state.actions).toEqual(
        withCvv
          ? ["continue", "pay", "challenge", "return"]
          : ["pay", "challenge", "return"]
      );
    },
    60_000
  );
}

browserTest(
  "fills each card field iframe and returns in the same tab exactly once",
  async () => {
    const result = await exercise("iframe-fields");
    expectSuccess(result);
    expect([...result.state.fields.keys()].sort()).toEqual([
      "card_number",
      "cardholder_email",
      "cardholder_name",
      "expiration_date",
      "security_code",
    ]);
    expect(
      [...result.state.fields.values()].every(
        ({ nonempty, correct }) => nonempty && correct
      )
    ).toBe(true);
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);

for (const field of ["security_code", "expiration_date"] as const)
  browserTest(
    `fills a slow same-origin ${field} iframe after sibling postMessage triggered initial about:blank`,
    async () => {
      const result = await exercise(
        `slow-${field}`,
        { slowCardField: { field } },
        { providerTransition: 6_000 }
      );
      expectSuccess(result);
      expect([...result.state.fields.keys()].sort()).toEqual([
        "card_number",
        "cardholder_email",
        "cardholder_name",
        "expiration_date",
        "security_code",
      ]);
      expect(result.state.fields.get(field)).toEqual({
        nonempty: true,
        typed: false,
        correct: true,
      });
      expect(result.state.actions).toEqual(actions);
    },
    60_000
  );

for (const [label, slowCardField] of [
  [
    "keeps a slow disabled security_code iframe as our card_entry_incomplete failure",
    { disabled: true, field: "security_code" as const },
  ],
  [
    "keeps a slow empty security_code iframe without 5xx as our card_entry_incomplete failure",
    { empty: true, field: "security_code" as const },
  ],
] as const)
  browserTest(
    label,
    async () => {
      const result = await exercise(
        `slow-fail-${slowCardField.field}-${"disabled" in slowCardField ? "disabled" : "empty"}`,
        { slowCardField },
        { providerTransition: 2500 }
      );
      expectFailure(
        result,
        "nexi_hosted_card_entry_card_entry_incomplete",
        true
      );
      expect(result.state.fields.has("security_code")).toBe(false);
    },
    60_000
  );

browserTest(
  "types into a hosted field when fill does not stick",
  async () => {
    const result = await exercise("fallback", { fallback: true });
    expectSuccess(result);
    expect(result.state.fields.get("card_number")).toEqual({
      nonempty: true,
      typed: true,
      correct: true,
    });
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);

browserTest(
  "fails fast after a real rejected card-data response",
  async () => {
    const result = await exercise("rejection", { continueOutcome: "reject" });
    expectFailure(result, "nexi_hosted_continue_card_submission_rejected");
    expect(result.state.actions).toEqual(["continue"]);
    expect(result.elapsedMs).toBeLessThan(15_000);
  },
  60_000
);

browserTest(
  "baselines earlier card-data rejections",
  async () => {
    const result = await exercise("baseline", { rejectionBaseline: true });
    expectSuccess(result);
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);

for (const outcome of ["error", "failure"] as const) {
  browserTest(
    `fails fast on the provider ${outcome} page`,
    async () => {
      const result = await exercise(`provider-${outcome}`, {
        continueOutcome: outcome,
      });
      expectFailure(result, `nexi_hosted_continue_provider_${outcome}_page`);
      expect(result.state.actions).toEqual(["continue"]);
    },
    60_000
  );
}

browserTest(
  "chooses failed authentication and returns from its payment error page",
  async () => {
    const result = await exercise(
      "failed-challenge",
      {},
      { challengeOutcome: "failed" }
    );
    expectSuccess(result);
    expect(result.state.actions).toEqual([
      "continue",
      "pay",
      "challenge_failure",
      "return",
    ]);
  },
  60_000
);

browserTest(
  "rejects an error page before failed authentication was chosen",
  async () => {
    const result = await exercise(
      "premature-error",
      { continueOutcome: "error" },
      { challengeOutcome: "failed" }
    );
    expectFailure(result, "nexi_hosted_continue_provider_error_page");
    expect(result.state.actions).toEqual(["continue"]);
  },
  60_000
);

browserTest(
  "annotates a stalled transition as a timeout with its last page state",
  async () => {
    const result = await exercise(
      "stall",
      { continueOutcome: "stall" },
      { providerTransition: 2500 }
    );
    expectFailure(result, "nexi_hosted_continue_card_entry_ready", true);
    expect(result.state.actions).toEqual(["continue"]);
  },
  60_000
);

for (const [name, scenario, state] of [
  [
    "blames Nexi for its stuck page after its server error in this payment",
    { serverError: "during-payment", stuckAfterChallenge: "nexi-page" },
    "provider_server_error",
  ],
  [
    "ignores a Nexi server error from before this payment",
    { serverError: "before-payment", stuckAfterChallenge: "nexi-page" },
    "unknown",
  ],
  [
    "keeps the app's own broken return page as its own fault after a Nexi server error",
    { serverError: "during-payment", stuckAfterChallenge: "own-page" },
    "unknown",
  ],
  [
    "blames Nexi for a 500 on 3ds2 notify even after an earlier attempt's 503 left the ring buffer",
    {
      evictPriorRequests: true,
      serverError: "before-payment",
      stuckAfterChallenge: "notify-500",
    },
    "provider_server_error",
  ],
  [
    "ignores an evicted earlier Nexi 503 when this payment gets no server error",
    {
      evictPriorRequests: true,
      serverError: "before-payment",
      stuckAfterChallenge: "nexi-page",
    },
    "unknown",
  ],
  [
    "keeps a 400 on 3ds2 notify as our failure even after an evicted earlier Nexi 503",
    {
      evictPriorRequests: true,
      serverError: "before-payment",
      stuckAfterChallenge: "notify-400",
    },
    "unknown",
  ],
  [
    "counts a Nexi 503 even when more than 500 request-log entries arrive before the next poll",
    {
      evictAfterServerError: true,
      stuckAfterChallenge: "nexi-page",
    },
    "provider_server_error",
  ],
  [
    "ignores a Nexi 503 on another tab in the same browser session",
    {
      otherTabServerError: true,
      stuckAfterChallenge: "nexi-page",
    },
    "unknown",
  ],
  [
    "ignores a Nexi 503 whose request began before this payment started",
    {
      prePaymentInFlightServerError: true,
      stuckAfterChallenge: "nexi-page",
    },
    "unknown",
  ],
  [
    "counts a Nexi 503 on a popup opened by this payment",
    {
      popupServerError: true,
      stuckAfterChallenge: "nexi-page",
    },
    "provider_server_error",
  ],
] as const)
  browserTest(
    name,
    async () => {
      const id = [
        "serverError" in scenario ? scenario.serverError : "none",
        scenario.stuckAfterChallenge,
        "evictPriorRequests" in scenario ? "evicted" : "",
        "evictAfterServerError" in scenario ? "between-polls" : "",
        "otherTabServerError" in scenario ? "other-tab" : "",
        "prePaymentInFlightServerError" in scenario ? "pre-flight" : "",
        "popupServerError" in scenario ? "popup-503" : "",
      ]
        .filter(Boolean)
        .join("-");
      const result = await exercise(id, scenario, { providerTransition: 2500 });
      expectFailure(result, `nexi_hosted_return_${state}`, true);
      expect(result.state.actions).toEqual(["continue", "pay", "challenge"]);
    },
    60_000
  );

browserTest(
  "fails fast on a card-data rejection even after an earlier rejection left the ring buffer",
  async () => {
    const result = await exercise(
      "evicted-rejection-baseline",
      {
        continueOutcome: "reject",
        evictPriorRequests: true,
        rejectionBaseline: true,
      },
      { providerTransition: 2500 }
    );
    expectFailure(result, "nexi_hosted_continue_card_submission_rejected");
    expect(result.state.actions).toEqual(["continue"]);
  },
  60_000
);

browserTest(
  "ignores an evicted earlier card-data rejection when this payment stalls without rejecting",
  async () => {
    const result = await exercise(
      "evicted-rejection-baseline-stall",
      {
        continueOutcome: "stall",
        evictPriorRequests: true,
        rejectionBaseline: true,
      },
      { providerTransition: 2500 }
    );
    expectFailure(result, "nexi_hosted_continue_card_entry_ready", true);
    expect(result.state.actions).toEqual(["continue"]);
  },
  60_000
);

for (const [name, id, scenario, state] of [
  [
    "blames Nexi when cardholder email field_settings returns 503 and leaves its iframe empty",
    "missing-email-503",
    {
      cardFieldFault: {
        field: "cardholder_email",
        omitInput: true,
        status: 503,
      },
      continueDisabled: true,
    },
    "provider_server_error",
  ],
  [
    "blames Nexi when cardholder name field_settings returns 503 and leaves its iframe empty",
    "missing-name-503",
    {
      cardFieldFault: {
        field: "cardholder_name",
        omitInput: true,
        status: 503,
      },
      continueDisabled: true,
    },
    "provider_server_error",
  ],
  [
    "keeps a disabled Continue as our failure when a missing cardholder field got no 5xx",
    "missing-email-404",
    {
      cardFieldFault: {
        field: "cardholder_email",
        omitInput: true,
        status: 404,
      },
      continueDisabled: true,
    },
    "card_entry_ready",
  ],
  [
    "keeps a disabled Continue as our failure when the 503 cardholder field still rendered",
    "present-email-503",
    {
      cardFieldFault: {
        field: "cardholder_email",
        omitInput: false,
        status: 503,
      },
      continueDisabled: true,
    },
    "card_entry_ready",
  ],
  [
    "ignores a cardholder field_settings 503 from an earlier hosted session",
    "earlier-email-503",
    {
      cardFieldFault: {
        field: "cardholder_email",
        omitInput: true,
        status: 503,
        timing: "before-payment",
      },
      continueDisabled: true,
    },
    "card_entry_ready",
  ],
] as const)
  browserTest(
    name,
    async () => {
      const result = await exercise(id, scenario, { providerTransition: 2500 });
      expectFailure(result, `nexi_hosted_continue_${state}`, true);
      expect(result.state.actions).toEqual([]);
    },
    60_000
  );

for (const [name, id, scenario, expectedCode] of [
  [
    "blames Nexi when BROWSER_DATA returns 503 and leaves card fields disabled",
    "browser-data-503-disabled",
    {
      continueDisabled: true,
      formSetupFault: { disableFields: true, status: 503 },
    },
    "nexi_hosted_card_entry_provider_server_error",
  ],
  [
    "clears a BROWSER_DATA 503 when a later BROWSER_DATA call returns 200",
    "browser-data-503-then-200",
    {
      continueDisabled: true,
      formSetupFault: { disableFields: true, status: 503, then200: true },
    },
    "nexi_hosted_card_entry_card_entry_incomplete",
  ],
  [
    "keeps disabled card fields as our failure when BROWSER_DATA returns 400",
    "browser-data-400-disabled",
    {
      continueDisabled: true,
      formSetupFault: { disableFields: true, status: 400 },
    },
    "nexi_hosted_card_entry_card_entry_incomplete",
  ],
  [
    "ignores a BROWSER_DATA 503 from an earlier hosted session",
    "earlier-browser-data-503",
    {
      continueDisabled: true,
      formSetupFault: {
        disableFields: true,
        status: 503,
        timing: "before-payment",
      },
    },
    "nexi_hosted_card_entry_card_entry_incomplete",
  ],
  [
    "leaves a ready card form untouched after a BROWSER_DATA 503",
    "browser-data-503-ready",
    {
      continueDisabled: true,
      formSetupFault: { disableFields: false, status: 503 },
    },
    "nexi_hosted_continue_card_entry_ready",
  ],
] as const)
  browserTest(
    name,
    async () => {
      const result = await exercise(id, scenario, { providerTransition: 2500 });
      expectFailure(result, expectedCode, true);
      expect(result.state.actions).toEqual([]);
    },
    60_000
  );

for (const [name, id, payOutcome, state] of [
  [
    "blames Nexi when Pay leaves the button enabled after finalize_payment returns 503",
    "pay-finalize-503",
    "finalize-503",
    "provider_server_error",
  ],
  [
    "keeps a stuck Pay button as our failure when no finalize_payment request was sent",
    "pay-stall-no-request",
    "stall-no-request",
    "pay_enabled",
  ],
  [
    "keeps a stuck Pay button as our failure when finalize_payment returns 400",
    "pay-finalize-400",
    "finalize-400",
    "pay_enabled",
  ],
  [
    "keeps a stuck Pay button as our failure when only an unrelated Nexi endpoint returns 503",
    "pay-stall-unrelated-503",
    "stall-unrelated-503",
    "pay_enabled",
  ],
  [
    "keeps a stuck Pay button as our failure when a later finalize_payment returns 200",
    "pay-finalize-503-then-200",
    "finalize-503-then-200",
    "pay_enabled",
  ],
] as const)
  browserTest(
    name,
    async () => {
      const result = await exercise(
        id,
        { payOutcome },
        { providerTransition: 2500 }
      );
      expectFailure(result, `nexi_hosted_pay_${state}`, true);
      expect(result.state.actions).toEqual(["continue", "pay"]);
    },
    60_000
  );

browserTest(
  "crosses an empty snapshot document and accepts a direct provider return",
  async () => {
    const result = await exercise("snapshot-gap", {
      snapshotGap: true,
      directReturn: true,
    });
    expectSuccess(result);
    expect(result.state.gaps).toBe(1);
    expect(result.state.actions).toEqual(["continue", "pay", "challenge"]);
  },
  60_000
);

browserTest(
  "accepts a return activation that navigates and then rejects",
  async () => {
    const result = await exercise("return-reject-navigation", {
      returnActivation: "navigate-and-reject",
    });
    expectSuccess(result);
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);

browserTest(
  "fails a rejected return activation without a return or a second activation",
  async () => {
    const result = await exercise("return-reject", {
      returnActivation: "reject",
    });
    expectFailure(result);
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);

browserTest(
  "calls the authorization callback once immediately before Pay",
  async () => {
    let calls = 0;
    const result = await exercise(
      "authorization",
      {},
      {
        beforeAuthorization: () => {
          calls += 1;
        },
      }
    );
    expectSuccess(result);
    expect(calls).toBe(1);
    expect(result.state.authorizationActions).toEqual([["continue"]]);
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);

browserTest(
  "a callback error stops authorization and annotates a defect",
  async () => {
    let calls = 0;
    const result = await exercise(
      "authorization-error",
      {},
      {
        beforeAuthorization: () => {
          calls += 1;
          throw new Error("Synthetic callback error");
        },
      }
    );
    expect(result.succeeded).toBe(false);
    expect(result.annotations).toEqual([
      {
        caseId: "browser-step",
        stepId: "drive-browser-step",
        outcome: "failed",
        failureKind: "defect",
      },
    ]);
    expect(result.steps).toContainEqual(
      expect.objectContaining({ outcome: "failed", failureKind: "defect" })
    );
    expect(result.failures).toEqual([]);
    expect(calls).toBe(1);
    expect(result.state.authorizationActions).toEqual([["continue"]]);
    expect(result.state.actions).toEqual(["continue"]);
  },
  60_000
);

browserTest(
  "a step cancellation prevents any later challenge action",
  async () => {
    let calls = 0;
    const result = await exercise(
      "cancellation",
      { disabledChallenge: true },
      {
        beforeAuthorization: () => {
          calls += 1;
        },
      },
      5000,
      ({ session }) =>
        Effect.andThen(
          session.use("enable challenge after cancellation", (page) =>
            page.locator("button").evaluateAll((buttons) => {
              for (const button of buttons) button.removeAttribute("disabled");
            })
          ),
          Effect.sleep(1500)
        )
    );
    expectFailure(result, undefined, true, "step");
    expect(calls).toBe(1);
    expect(result.state.authorizationActions).toEqual([["continue"]]);
    expect(result.state.actions).toEqual(["continue", "pay"]);
  },
  60_000
);

browserTest(
  "waits for the returned popup to close and reactivates checkout",
  async () => {
    let remaining = 0;
    const result = await exercise(
      "popup",
      { popup: true },
      {},
      40_000,
      ({ session }) =>
        session.use("inspect returned checkout", async (page) => {
          remaining = page.context().pages().length;
          expect(new URL(page.url()).pathname).toStartWith(
            "/reservation/status/"
          );
        })
    );
    expectSuccess(result);
    expect(remaining).toBe(1);
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);

browserTest(
  "bounds the wait for a returned popup that never closes",
  async () => {
    const result = await exercise(
      "popup-open",
      { popup: true, keepPopup: true },
      { providerTransition: 2500 }
    );
    expectFailure(result, undefined, true);
    expect(result.state.actions).toEqual(actions);
  },
  60_000
);
