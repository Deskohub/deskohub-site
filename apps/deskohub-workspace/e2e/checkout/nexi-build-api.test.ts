import { expect, test } from "bun:test";
import {
  findNexiCardFormFaults,
  formatNexiBuildFailureCodes,
  formatNexiBuildFailureLine,
  isNexiServerErrorResponse,
  lacksNexiChallengeScript,
  listNexiBuildFailureCodes,
  parseNexiBuildFailures,
  parseNexiBuildResponses,
  summarizeNexiBuildFailureBody,
  tookNexiChallengeRejection,
} from "./nexi-build-api";

test("keeps only provider codes from a failed hosted-field response body", () => {
  const summary = summarizeNexiBuildFailureBody(
    JSON.stringify({
      cardholderName: "Synthetic Customer",
      errors: [
        { code: "GW0027", description: "free text" },
        { code: "not a code" },
      ],
      fieldStatus: [
        { event: "FIELD_INVALID", id: "CARD_NUMBER", value: "secret" },
        { event: "FIELD_VALID", id: "custom-field" },
      ],
      state: "CARD_DATA",
      workflowState: "free text",
    })
  );

  expect(summary).toEqual({
    errors: [{ code: "GW0027" }],
    fieldStatus: [
      { event: "FIELD_INVALID", id: "CARD_NUMBER" },
      { event: "FIELD_VALID", id: "[other]" },
    ],
    state: "CARD_DATA",
  });
  expect(summary && listNexiBuildFailureCodes(summary)).toEqual([
    "GW0027",
    "CARD_DATA",
  ]);
  expect(summarizeNexiBuildFailureBody("<html>error</html>")).toBeUndefined();
  expect(
    summarizeNexiBuildFailureBody(JSON.stringify({ message: "free text" }))
  ).toBeUndefined();
});

test("round-trips code-only failure lines through the session network log", () => {
  const line = formatNexiBuildFailureLine({
    codes: ["GW0027"],
    endpoint: "card-data",
    status: 400,
  });
  expect(line).toBe("nexi-build-failure 400 card-data GW0027");

  const networkLog = [
    "POST https://xpay.nexigroup.com/fe/build/text/",
    "400 POST https://xpay.nexigroup.com/fe/build/text/",
    line,
    "nexi-build-failure 500 validate-and-pay GW0001,PAYMENT_FAILED",
    "nexi-build-failure 400 unknown-endpoint GW0027",
    "nexi-build-failure 400 card-data lowercase",
  ].join("\n");

  const failures = parseNexiBuildFailures(networkLog);
  expect(failures).toEqual([
    { codes: ["GW0027"], endpoint: "card-data", status: 400 },
    {
      codes: ["GW0001", "PAYMENT_FAILED"],
      endpoint: "validate-and-pay",
      status: 500,
    },
  ]);
  expect(formatNexiBuildFailureCodes(failures)).toBe(
    "card-data HTTP 400 GW0027; validate-and-pay HTTP 500 GW0001,PAYMENT_FAILED"
  );
  expect(formatNexiBuildFailureCodes([])).toBe("none observed");
  // The code-only line never counts as a response of its own.
  expect(parseNexiBuildResponses(networkLog)).toEqual([
    { endpoint: "card-data", method: "POST", status: 400 },
  ]);
});

const sandbox = "https://xpaysandbox.nexigroup.com";
const challenge = `${sandbox}/authorization-stub/ui`;

test("recognizes 5xx responses of Nexi's own hosts alone", () => {
  expect(
    isNexiServerErrorResponse(new URL(`${sandbox}/monetaweb/3ds2/notify`), 500)
  ).toBe(true);
  expect(
    isNexiServerErrorResponse(new URL(`${sandbox}/fe/v2/build/state`), 503)
  ).toBe(true);
  expect(
    isNexiServerErrorResponse(new URL(`${sandbox}/fe/build/text/`), 404)
  ).toBe(false);
  expect(
    isNexiServerErrorResponse(
      new URL("https://workspace.example.test/en-US/checkout/pay"),
      500
    )
  ).toBe(false);
  expect(
    isNexiServerErrorResponse(
      new URL("https://nexigroup.com.example.test/monetaweb"),
      500
    )
  ).toBe(false);
});

test("notices only a script missing from the challenge page opened last", () => {
  const opened = `200 GET ${challenge}/threeds/one/synthetic/auth`;
  const missing = `404 GET ${challenge}/static/js/main.synthetic.js`;
  const lacks = (...lines: readonly string[]) =>
    lacksNexiChallengeScript(lines.join("\n"));

  expect(lacks(opened, missing)).toBe(true);
  expect(lacks(missing, opened)).toBe(false);
  expect(lacks(opened, missing.replace("404", "200"))).toBe(false);
  // The browser check before Pay runs the same script in a frame.
  expect(lacks(opened.replace("/auth", "/gdi"), missing)).toBe(false);
  expect(
    lacks(opened, "404 GET https://workspace.example.test/static/js/main.js")
  ).toBe(false);
});

test("notices only a rejection Nexi took on the challenge page opened last", () => {
  const opened = `200 GET ${challenge}/threeds/one/synthetic/auth`;
  const rejected = `200 POST ${sandbox}/npg-be-authorization-stub/api/public/threeds/one/synthetic/auth/reject`;
  const took = (...lines: readonly string[]) =>
    tookNexiChallengeRejection(lines.join("\n"));

  expect(took(opened, rejected)).toBe(true);
  expect(took(rejected, opened)).toBe(false);
  expect(took(opened, rejected.replace("200", "500"))).toBe(false);
  expect(took(opened, rejected.replace("/reject", "/authorize"))).toBe(false);
  expect(took(rejected)).toBe(false);
});

test("reads what Nexi's server failed at for the card form from its last answers", () => {
  const field = (status: number, id: string) =>
    `${status} GET ${sandbox}/fe/build/field_settings/${id}`;
  const check = (status: number) =>
    `${status} GET ${sandbox}/fe/build/check_gdi_result`;
  const browserData = (status: number) =>
    `${status} POST ${sandbox}/fe/build/text/BROWSER_DATA`;
  const state = (status: number) =>
    `${status} GET ${sandbox}/fe/v2/build/state`;

  expect(
    findNexiCardFormFaults(
      [
        field(503, "EXPIRATION_DATE"),
        field(503, "CARD_NUMBER"),
        field(200, "CARD_NUMBER"),
        field(404, "SECURITY_CODE"),
        "503 GET https://workspace.example.test/fe/build/field_settings/CARDHOLDER_NAME",
        check(200),
        check(503),
      ].join("\n")
    )
  ).toEqual({
    browserCheckFailed: true,
    failedFields: ["EXPIRATION_DATE"],
    formSetupFailed: false,
  });
  expect(findNexiCardFormFaults([check(500), check(200)].join("\n"))).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: false,
  });
  expect(
    findNexiCardFormFaults(
      [
        `503 GET ${sandbox}/fe/build/field_settings/CARDHOLDER_EMAIL?lang=0`,
        `503 GET ${sandbox}/fe/build/field_settings/CARDHOLDER_NAME?lang=0`,
        `200 GET ${sandbox}/fe/build/field_settings/CARDHOLDER_NAME?lang=0`,
        `400 GET ${sandbox}/fe/build/field_settings/CARD_NUMBER?lang=0`,
      ].join("\n")
    )
  ).toEqual({
    browserCheckFailed: false,
    failedFields: ["CARDHOLDER_EMAIL"],
    formSetupFailed: false,
  });
  expect(
    findNexiCardFormFaults(
      [
        `200 GET ${sandbox}/hpp/nexi/first-session?operationId=1`,
        `503 GET ${sandbox}/fe/build/field_settings/CARDHOLDER_EMAIL?lang=0`,
        browserData(503),
        state(503),
        check(503),
        `200 GET ${sandbox}/hpp/nexi/second-session?operationId=2`,
        `200 GET ${sandbox}/fe/build/field_settings/CARD_NUMBER?lang=0`,
      ].join("\n")
    )
  ).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: false,
  });

  // A 5xx on any form-level /fe/build/ call needed before the card form is
  // ready (BROWSER_DATA, state, or another setup path) flags formSetupFailed;
  // a later 2xx on that path clears it, while a 2xx on another path does not.
  expect(
    findNexiCardFormFaults(
      [
        `200 GET ${sandbox}/hpp/nexi/session-1`,
        state(200),
        field(200, "CARD_NUMBER"),
        browserData(503),
        state(200),
      ].join("\n")
    )
  ).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: true,
  });
  expect(
    findNexiCardFormFaults([browserData(503), browserData(200)].join("\n"))
  ).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: false,
  });
  expect(
    findNexiCardFormFaults([browserData(503), browserData(204)].join("\n"))
  ).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: false,
  });
  expect(findNexiCardFormFaults(state(503))).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: true,
  });
  expect(findNexiCardFormFaults([state(503), state(200)].join("\n"))).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: false,
  });
  expect(
    findNexiCardFormFaults(`503 GET ${sandbox}/fe/build/session_config`)
  ).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: true,
  });

  // 4xx, non-Nexi hosts, field_settings, and post-ready build calls never flag
  // formSetupFailed.
  expect(
    findNexiCardFormFaults(
      [
        browserData(400),
        state(404),
        "503 POST https://workspace.example.test/fe/build/text/BROWSER_DATA",
        "503 POST https://nexigroup.com.example.test/fe/build/text/BROWSER_DATA",
        `503 GET ${sandbox}/fe/build/field_settings/UNKNOWN_FIELD`,
        `503 POST ${sandbox}/fe/build/text/`,
        `503 POST ${sandbox}/fe/build/finalize_payment`,
        `503 GET ${sandbox}/fe/build/validateAndPay`,
      ].join("\n")
    )
  ).toEqual({
    browserCheckFailed: false,
    failedFields: [],
    formSetupFailed: false,
  });
});
