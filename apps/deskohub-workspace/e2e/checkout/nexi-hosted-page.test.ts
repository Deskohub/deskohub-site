import { expect, test } from "bun:test";
import { parseNexiBuildResponses } from "./nexi-build-api";
import {
  classifyNexiHostedPage,
  findNexiCardField,
  findNexiControl,
  formatNexiBuildFailures,
  hasNexiControl,
  isNexiCardDataRejection,
  isTerminalNexiHostedPageState,
  type NexiHostedPageObservation,
  parseNexiSnapshot,
  toNexiHostedPageStateCode,
} from "./nexi-hosted-page";

// Shape of the Nexi XPay sandbox card page as Playwright reports it from the
// main document: every hosted field lives in its own iframe.
const cardFormSnapshot = ({
  continueDisabled = false,
  fieldsDisabled = false,
}: {
  readonly continueDisabled?: boolean;
  readonly fieldsDisabled?: boolean;
} = {}) => {
  const disabled = fieldsDisabled ? " [disabled]" : "";
  return [
    "- main [ref=e3]:",
    "  - generic [ref=e11]:",
    '    - button "Nexi Logo" [ref=e13]:',
    '      - img "Nexi Logo" [ref=e14]',
    '    - button "Open" [ref=e22]:',
    '  - heading "XPAY | Checkout" [level=1] [ref=e25]',
    "  - generic [ref=e35]:",
    '    - heading "Enter your card information" [level=2] [ref=e36]',
    "    - generic [ref=e38]:",
    "      - text: Card number",
    "      - iframe [ref=e39]:",
    "        - generic [ref=f1e5]:",
    '          - textbox "Card number" [ref=f1e6]:',
    "            - /placeholder: Enter the card number",
    '      - img "VISA" [ref=e76]',
    "    - generic [ref=e41]:",
    "      - iframe [ref=e42]:",
    "        - generic [ref=f2e5]:",
    `          - textbox "Expiration date"${disabled} [ref=f2e6]:`,
    "    - generic [ref=e44]:",
    '      - button "info" [ref=e48] [cursor=pointer]:',
    "      - iframe [ref=e53]:",
    "        - generic [ref=f3e5]:",
    `          - textbox "CVV"${disabled} [ref=f3e6]:`,
    "    - generic [ref=e55]:",
    "      - iframe [ref=e56]:",
    "        - generic [ref=f4e5]:",
    `          - textbox "First Name"${disabled} [ref=f4e6]:`,
    "    - generic [ref=e58]:",
    "      - iframe [ref=e59]:",
    "        - generic [ref=f5e5]:",
    `          - textbox "Email"${disabled} [ref=f5e6]:`,
    `    - button "Continue"${continueDisabled ? " [disabled]" : ""} [active] [ref=e77] [cursor=pointer]:`,
    "      - generic [ref=e79]: Continue",
    '  - generic "Abort payment" [ref=e62] [cursor=pointer]:',
  ].join("\n");
};

const observe = (
  overrides: Partial<NexiHostedPageObservation> = {}
): NexiHostedPageObservation => ({
  cardDataRejections: 0,
  cardFormFaults: {
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: false,
  },
  challengeScriptMissing: false,
  isReturnUrl: false,
  responses: [],
  serverErrors: 0,
  snapshot: cardFormSnapshot(),
  url: "https://xpaysandbox.nexigroup.com/hpp/nexi/session/card",
  ...overrides,
});

test("locates each hosted card field and the iframe that owns it", () => {
  const nodes = parseNexiSnapshot(cardFormSnapshot({ fieldsDisabled: true }));

  expect(findNexiCardField(nodes, "card_number")).toEqual({
    enabled: true,
    frameRef: "e39",
    ref: "f1e6",
  });
  expect(findNexiCardField(nodes, "expiration_date")).toEqual({
    enabled: false,
    frameRef: "e42",
    ref: "f2e6",
  });
  expect(findNexiCardField(nodes, "cardholder_email")).toEqual({
    enabled: false,
    frameRef: "e59",
    ref: "f5e6",
  });
  // A sibling outside an iframe is not attributed to the preceding iframe.
  expect(nodes.find((node) => node.ref === "e76")?.frameRef).toBeUndefined();
});

test("locates a framed card field from a default-mode iframe snapshot without child refs", () => {
  const nodes = parseNexiSnapshot(
    [
      '- textbox "Card number"',
      "- iframe [ref=e47]:",
      '  - textbox "CVV":',
      "    - /placeholder: e.g. 123",
      "- iframe [ref=e36]:",
      '  - textbox "Expiration date" [disabled]:',
    ].join("\n")
  );

  // An unframed textbox without a ref has no locator target.
  expect(findNexiCardField(nodes, "card_number")).toBeUndefined();
  expect(findNexiCardField(nodes, "security_code")).toEqual({
    enabled: true,
    frameRef: "e47",
  });
  expect(findNexiCardField(nodes, "expiration_date")).toEqual({
    enabled: false,
    frameRef: "e36",
  });
});

test("matches Nexi controls by role and accessible name, not substrings", () => {
  const nodes = parseNexiSnapshot(
    [
      '- button "Abort payment" [ref=e1]',
      '- button "Click to Pay" [ref=e2]',
      '- button "PayPal" [ref=e3]',
      "- iframe [ref=e4]:",
      '  - button "Pay" [ref=f1e1]',
      '- link "Pay" [ref=e5]',
      '- button "Pay" [disabled] [ref=e6]',
      '- button "PAY €208.80" [ref=e7]',
      '- button "Pay" [ref=e8]',
    ].join("\n")
  );

  expect(findNexiControl(nodes, "pay")).toEqual({ enabled: true, ref: "e8" });
  expect(
    findNexiControl(parseNexiSnapshot('- button "PAY €208.80" [ref=e7]'), "pay")
  ).toEqual({ enabled: true, ref: "e7" });
  expect(
    findNexiControl(parseNexiSnapshot('- button "Confirm" [ref=e10]'), "pay")
  ).toEqual({ enabled: true, ref: "e10" });
  expect(
    findNexiControl(parseNexiSnapshot('- button "Conferma" [ref=e12]'), "pay")
  ).toEqual({ enabled: true, ref: "e12" });
  expect(
    findNexiControl(parseNexiSnapshot('- button "Verify" [ref=e11]'), "pay")
  ).toEqual({ enabled: true, ref: "e11" });
  expect(
    findNexiControl(parseNexiSnapshot('- button "Verifica" [ref=e13]'), "pay")
  ).toEqual({ enabled: true, ref: "e13" });
  expect(
    findNexiControl(
      parseNexiSnapshot(
        '- button "Unverified" [ref=e14]\n- button "Reconfirm" [ref=e15]'
      ),
      "pay"
    )
  ).toBeUndefined();
  expect(
    findNexiControl(
      parseNexiSnapshot(
        [
          '- button "Abort payment" [ref=e1]',
          '- button "PayPal" [ref=e3]',
        ].join("\n")
      ),
      "pay"
    )
  ).toBeUndefined();
  expect(
    findNexiControl(
      parseNexiSnapshot('- button "TORNA AL NEGOZIO" [ref=e9]'),
      "return"
    )
  ).toEqual({ enabled: true, ref: "e9" });
  const challenge = parseNexiSnapshot(
    [
      '- button "AUTENTICAZIONE FALLITA" [ref=e10]',
      '- button "AUTENTICAZIONE RIUSCITA" [ref=e11]',
    ].join("\n")
  );
  expect(findNexiControl(challenge, "challenge")).toEqual({
    enabled: true,
    ref: "e11",
  });
  expect(findNexiControl(challenge, "challenge_failure")).toEqual({
    enabled: true,
    ref: "e10",
  });
});

test("keeps only Nexi hosted-field API statuses from the session log", () => {
  const responses = parseNexiBuildResponses(
    [
      "POST https://xpaysandbox.nexigroup.com/fe/build/text/",
      "200 GET https://xpaysandbox.nexigroup.com/fe/build/field_settings/CARD_NUMBER?lang=0",
      "200 POST https://xpaysandbox.nexigroup.com/fe/build/text/BROWSER_DATA",
      "400 POST https://xpaysandbox.nexigroup.com/fe/build/text/",
      "500 GET https://xpaysandbox.nexigroup.com/fe/v2/build/state",
      "500 GET https://xpaysandbox.nexigroup.com/fe/build/validateAndPay",
      "200 GET https://xpaysandbox.nexigroup.com/fe/build/check_gdi_result",
      "400 POST https://deskohub-workspace.example.vercel.app/fe/build/text/",
      "404 GET https://xpaysandbox.nexigroup.com/hpp/static/missing.js",
      "200 GET https://xpaysandbox.nexigroup.com/fe/build/text/ failed: net::ERR_ABORTED",
    ].join("\n")
  );

  expect(responses).toEqual([
    { endpoint: "other", method: "GET", status: 200 },
    { endpoint: "browser-data", method: "POST", status: 200 },
    { endpoint: "card-data", method: "POST", status: 400 },
    { endpoint: "state", method: "GET", status: 500 },
    { endpoint: "validate-and-pay", method: "GET", status: 500 },
    { endpoint: "gdi-result", method: "GET", status: 200 },
  ]);
  expect(responses.filter(isNexiCardDataRejection)).toHaveLength(1);
  expect(formatNexiBuildFailures(responses)).toBe(
    "Nexi build API failures: card-data HTTP 400, state HTTP 500, validate-and-pay HTTP 500"
  );
  expect(formatNexiBuildFailures([])).toBe(
    "Nexi build API failures: none observed"
  );
});

test("counts only failed card-data saves as rejections", () => {
  expect(
    parseNexiBuildResponses(
      [
        "500 POST https://xpaysandbox.nexigroup.com/fe/build/text/",
        "400 GET https://xpaysandbox.nexigroup.com/fe/build/text/",
        "200 POST https://xpaysandbox.nexigroup.com/fe/build/text/",
        "400 POST https://example.com/fe/build/text/",
      ].join("\n")
    ).filter(isNexiCardDataRejection)
  ).toHaveLength(1);
});

test("classifies the card form, including the inert form after a rejected save", () => {
  expect(classifyNexiHostedPage(observe())).toEqual({
    kind: "card-entry",
    providerServerError: false,
    ready: true,
  });
  expect(
    classifyNexiHostedPage(
      observe({ snapshot: cardFormSnapshot({ fieldsDisabled: true }) })
    )
  ).toEqual({
    kind: "card-entry",
    providerServerError: false,
    ready: false,
  });

  const rejected = classifyNexiHostedPage(
    observe({
      cardDataRejections: 1,
      responses: [{ endpoint: "card-data", method: "POST", status: 400 }],
      snapshot: cardFormSnapshot({ fieldsDisabled: true }),
    })
  );
  expect(rejected).toEqual({ kind: "card-submission-rejected" });
  expect(isTerminalNexiHostedPageState(rejected)).toBe(true);
});

test("classifies Nexi provider error pages before any control", () => {
  const errorPage = [
    "- main [ref=e3]:",
    '  - heading "Payment error" [level=1] [ref=e86]',
    '  - button "Back to the shop" [ref=e94] [cursor=pointer]:',
  ].join("\n");

  expect(
    classifyNexiHostedPage(
      observe({
        snapshot: errorPage,
        url: "https://xpaysandbox.nexigroup.com/hpp/nexi/error?operationId=x",
      })
    )
  ).toEqual({ kind: "provider-error-page" });
  expect(
    classifyNexiHostedPage(
      observe({ snapshot: errorPage, url: "https://example.test/other" })
    )
  ).toEqual({ kind: "provider-error-page" });
  expect(
    classifyNexiHostedPage(
      observe({
        snapshot: '- heading "OPS! Something went wrong" [level=1] [ref=e2]',
        url: "https://xpaysandbox.nexigroup.com/phoenix-0.0/challenge_hpp.html",
      })
    )
  ).toEqual({ kind: "provider-failure-page" });
});

test("classifies payment progress, return, and missing snapshots", () => {
  expect(
    classifyNexiHostedPage(observe({ snapshot: '- button "PAY" [ref=e7]' }))
  ).toEqual({ control: "pay", enabled: true, kind: "control" });
  expect(
    classifyNexiHostedPage(
      observe({ snapshot: '- button "Authentication successful" [ref=e43]' })
    )
  ).toEqual({ control: "challenge", enabled: true, kind: "control" });
  expect(
    classifyNexiHostedPage(
      observe({ isReturnUrl: true, snapshot: "", url: undefined })
    )
  ).toEqual({ kind: "returned" });
  expect(classifyNexiHostedPage(observe({ snapshot: "" }))).toEqual({
    kind: "snapshot-unavailable",
  });
});

test("blames a Nexi server error only for an unknown page of Nexi's own", () => {
  const unknown = { serverErrors: 1, snapshot: '- generic [ref=e2]: "..."' };
  const providerServerError = (
    overrides: Partial<NexiHostedPageObservation>
  ) => {
    const state = classifyNexiHostedPage(observe({ ...unknown, ...overrides }));
    return state.kind === "unknown" && state.providerServerError;
  };
  expect(providerServerError({})).toBe(true);
  expect(providerServerError({ serverErrors: 0 })).toBe(false);
  expect(providerServerError({ url: undefined })).toBe(false);
  expect(
    providerServerError({
      url: "https://workspace.example.test/en-US/checkout/pay/return/synthetic",
    })
  ).toBe(false);
});

test("blames a missing Nexi script only for a blank page of Nexi's own", () => {
  const blank = { challengeScriptMissing: true, snapshot: "" };
  const kind = (overrides: Partial<NexiHostedPageObservation>) =>
    classifyNexiHostedPage(observe({ ...blank, ...overrides })).kind;

  const missing = classifyNexiHostedPage(observe(blank));
  expect(missing).toEqual({ kind: "provider-script-missing" });
  expect(isTerminalNexiHostedPageState(missing)).toBe(true);
  expect(kind({ challengeScriptMissing: false })).toBe("snapshot-unavailable");
  expect(kind({ snapshot: cardFormSnapshot() })).toBe("card-entry");
  expect(kind({ url: undefined })).toBe("snapshot-unavailable");
  expect(
    kind({ url: "https://workspace.example.test/en-US/checkout/pay" })
  ).toBe("snapshot-unavailable");
});

test("blames Nexi for a stuck card form only for what its own server failed at", () => {
  const withoutExpiry = cardFormSnapshot().replace(
    'textbox "Expiration date"',
    "generic"
  );
  const code = (
    cardFormFaults: Partial<NexiHostedPageObservation["cardFormFaults"]>,
    snapshot = cardFormSnapshot(),
    url = "https://xpaysandbox.nexigroup.com/hpp/nexi/session/card"
  ) =>
    toNexiHostedPageStateCode(
      classifyNexiHostedPage(
        observe({
          cardFormFaults: {
            browserCheckFailed: false,
            failedFields: [],
            formSetupFailed: false,
            ...cardFormFaults,
          },
          snapshot,
          url,
        })
      )
    );

  expect(code({ failedFields: ["EXPIRATION_DATE"] }, withoutExpiry)).toBe(
    "provider_server_error"
  );
  // Another field failed, or the failed one is there after all.
  expect(code({ failedFields: ["CARD_NUMBER"] }, withoutExpiry)).toBe(
    "card_entry_incomplete"
  );
  expect(code({ failedFields: ["EXPIRATION_DATE"] })).toBe("card_entry_ready");
  expect(code({ browserCheckFailed: true })).toBe("provider_server_error");

  // A form-level setup 5xx (such as POST /fe/build/text/BROWSER_DATA or
  // GET /fe/v2/build/state) explains an unready card form on Nexi's own page,
  // stays non-terminal, leaves a ready form untouched, and never excuses our
  // own page.
  const allDisabled = cardFormSnapshot({
    continueDisabled: true,
    fieldsDisabled: true,
  }).replace(
    'textbox "Card number" [ref=f1e6]:',
    'textbox "Card number" [disabled] [ref=f1e6]:'
  );
  const stuckAfterSetup5xx = classifyNexiHostedPage(
    observe({
      cardFormFaults: {
        browserCheckFailed: false,
        failedFields: [],
        formSetupFailed: true,
      },
      snapshot: allDisabled,
    })
  );
  expect(stuckAfterSetup5xx).toEqual({
    kind: "card-entry",
    providerServerError: true,
    ready: false,
  });
  expect(toNexiHostedPageStateCode(stuckAfterSetup5xx)).toBe(
    "provider_server_error"
  );
  expect(isTerminalNexiHostedPageState(stuckAfterSetup5xx)).toBe(false);
  expect(
    code(
      { formSetupFailed: true },
      cardFormSnapshot({ continueDisabled: true, fieldsDisabled: true })
    )
  ).toBe("provider_server_error");
  expect(code({ formSetupFailed: false }, allDisabled)).toBe(
    "card_entry_incomplete"
  );
  expect(code({ formSetupFailed: true })).toBe("card_entry_ready");
  expect(
    code(
      { formSetupFailed: true },
      allDisabled,
      "https://workspace.example.test/en-US/checkout/pay"
    )
  ).toBe("card_entry_incomplete");
  expect(
    toNexiHostedPageStateCode(
      classifyNexiHostedPage(
        observe({
          cardFormFaults: {
            browserCheckFailed: false,
            failedFields: [],
            formSetupFailed: true,
          },
          snapshot: allDisabled,
          url: undefined,
        })
      )
    )
  ).toBe("card_entry_incomplete");
  expect(
    code(
      { browserCheckFailed: true },
      cardFormSnapshot(),
      "https://workspace.example.test/en-US/checkout/pay"
    )
  ).toBe("card_entry_ready");
  expect(
    code(
      { failedFields: ["EXPIRATION_DATE"] },
      withoutExpiry,
      "https://workspace.example.test/en-US/checkout/pay"
    )
  ).toBe("card_entry_incomplete");

  // Cardholder name and email iframes are also part of Nexi's card form: when
  // Nexi returns 5xx for their field_settings, the iframe stays empty and
  // Continue stays disabled.
  const withoutEmail = cardFormSnapshot({ continueDisabled: true }).replace(
    '          - textbox "Email" [ref=f5e6]:\n',
    ""
  );
  const withoutName = cardFormSnapshot({ continueDisabled: true }).replace(
    '          - textbox "First Name" [ref=f4e6]:\n',
    ""
  );

  expect(code({ failedFields: ["CARDHOLDER_EMAIL"] }, withoutEmail)).toBe(
    "provider_server_error"
  );
  expect(code({ failedFields: ["CARDHOLDER_NAME"] }, withoutName)).toBe(
    "provider_server_error"
  );
  // Missing cardholder field without its own 5xx (or with only an unrelated
  // 5xx or a different field's 5xx) must stay our failure.
  expect(code({ failedFields: [] }, withoutEmail)).toBe("card_entry_ready");
  expect(code({ failedFields: ["CARDHOLDER_NAME"] }, withoutEmail)).toBe(
    "card_entry_ready"
  );
  expect(code({ failedFields: ["CARDHOLDER_EMAIL"] }, withoutName)).toBe(
    "card_entry_ready"
  );
  expect(
    toNexiHostedPageStateCode(
      classifyNexiHostedPage(
        observe({
          cardFormFaults: {
            browserCheckFailed: false,
            failedFields: [],
            formSetupFailed: false,
          },
          serverErrors: 1,
          snapshot: withoutEmail,
        })
      )
    )
  ).toBe("card_entry_ready");
  // When the field actually rendered despite an earlier fault, keep it ours.
  expect(code({ failedFields: ["CARDHOLDER_EMAIL"] })).toBe("card_entry_ready");
  expect(code({ failedFields: ["CARDHOLDER_NAME"] })).toBe("card_entry_ready");
});

test("blames Nexi for a stuck Pay control only after a finalize_payment 5xx on Nexi's own page", () => {
  const paySnapshot = '- button "Pay" [ref=e134]';
  const stuckPay = classifyNexiHostedPage(
    observe({
      payFinalizationServerError: true,
      snapshot: paySnapshot,
    })
  );
  expect(stuckPay).toEqual({
    control: "pay",
    enabled: true,
    kind: "control",
    providerServerError: true,
  });
  expect(toNexiHostedPageStateCode(stuckPay)).toBe("provider_server_error");
  expect(isTerminalNexiHostedPageState(stuckPay)).toBe(false);

  // Without finalize_payment 5xx, on our own host, or on another control, keep the control state.
  expect(
    toNexiHostedPageStateCode(
      classifyNexiHostedPage(
        observe({
          payFinalizationServerError: false,
          serverErrors: 1,
          snapshot: paySnapshot,
        })
      )
    )
  ).toBe("pay_enabled");
  expect(
    toNexiHostedPageStateCode(
      classifyNexiHostedPage(
        observe({
          payFinalizationServerError: true,
          snapshot: paySnapshot,
          url: "https://workspace.example.test/en-US/checkout/pay",
        })
      )
    )
  ).toBe("pay_enabled");
  expect(
    toNexiHostedPageStateCode(
      classifyNexiHostedPage(
        observe({
          payFinalizationServerError: true,
          snapshot: '- button "Authentication successful" [ref=e20]',
        })
      )
    )
  ).toBe("challenge_enabled");
});

test("detects a disabled Nexi control even when Playwright omits its ref", () => {
  const nodes = parseNexiSnapshot(
    [
      "- main [ref=e3]:",
      "  - iframe [ref=e10]:",
      '    - button "Continue" [disabled]:',
      '  - button "Continue" [disabled]:',
      '  - button "Abort payment" [ref=e20]:',
    ].join("\n")
  );
  expect(findNexiControl(nodes, "continue")).toBeUndefined();
  expect(hasNexiControl(nodes, "continue")).toBe(true);
  expect(hasNexiControl(nodes, "pay")).toBe(false);
  expect(
    hasNexiControl(
      parseNexiSnapshot(
        ["- iframe [ref=e10]:", '  - button "Continue" [disabled]:'].join("\n")
      ),
      "continue"
    )
  ).toBe(false);
});
