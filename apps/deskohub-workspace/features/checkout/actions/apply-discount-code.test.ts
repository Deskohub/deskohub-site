import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { Duration } from "effect";
import { payStateTokenQueryParam } from "@/features/checkout/backend/checkout/pay-state";
import type { ApplyDiscountCodeInput } from "@/features/checkout/backend/checkout/pay-state-discount-code-input";
import { isLocale } from "@/features/i18n";
import type { WorkspaceActionOptions } from "@/shared/backend/workspace-action";
import type { ApplyDiscountCodeActionResult } from "./apply-discount-code";

mock.module("server-only", () => ({}));

const redirectMock = mock((_url: string) => {
  throw new Error("NEXT_REDIRECT");
});

const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  redirect: redirectMock,
  RedirectType: { replace: "replace" },
  unstable_rethrow: () => undefined,
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
  permanentRedirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
}));

// The wrapper's action pipeline is covered by the pay-state action tests;
// here the sealed result is stubbed so the redirect routing is what runs.
mock.module("@/shared/backend/workspace-action", () => ({
  defineWorkspaceAction:
    (_options: WorkspaceActionOptions<never>, _handler: never) =>
    async (input: ApplyDiscountCodeInput) => {
      actionInputs.push(input);
      return { data: operationResult };
    },
  workspaceActionDeadline: Duration.seconds(45),
}));

let operationResult: ApplyDiscountCodeActionResult | undefined;
const actionInputs: Array<ApplyDiscountCodeInput> = [];

const runForm = async (
  result: ApplyDiscountCodeActionResult | undefined,
  input: {
    readonly locale?: string;
    readonly payStateToken: string;
    readonly submittedCode?: string | Blob;
  }
) => {
  operationResult = result;
  actionInputs.length = 0;
  redirectMock.mockClear();
  const { applyDiscountCodeForm } = await import("./apply-discount-code");
  const formData = new FormData();
  formData.set("submittedCode", input.submittedCode ?? "save20");

  let redirectError: unknown;
  try {
    const locale = input.locale ?? "en-US";
    if (isLocale(locale)) {
      await applyDiscountCodeForm(locale, input.payStateToken, formData);
    } else {
      // A malformed request still reaches the real Server Action boundary.
      await Reflect.apply(applyDiscountCodeForm, undefined, [
        locale,
        input.payStateToken,
        formData,
      ]);
    }
  } catch (error) {
    redirectError = error;
  }

  assert(redirectError instanceof Error, "Expected the redirect signal");
  expect(redirectError.message).toBe("NEXT_REDIRECT");
  expect(redirectMock).toHaveBeenCalledTimes(1);
  const [call] = redirectMock.mock.calls;
  assert(call, "Expected the redirect call");
  const [url] = call;
  return url;
};

describe("applyDiscountCodeForm", () => {
  test.each(["accepted", "already_accepted"] as const)(
    "redirects a referral %s result to its fresh signed summary",
    async (status) => {
      const freshPayUrl = "/en-US/checkout/pay?payState=fresh-referral-state";
      const redirectedUrl = await runForm(
        {
          status,
          freshPayUrl,
          freshPayStateToken: "fresh-referral-state",
          expiresAt: "2026-06-01T10:08:00Z",
        },
        { payStateToken: "original-token", submittedCode: "RFL12345" }
      );

      expect(redirectedUrl).toBe(`${freshPayUrl}&referralApplied=1`);
    }
  );

  test.each(["applied", "pricing_changed"] as const)(
    "does not carry referral feedback onto an ordinary %s URL",
    async (status) => {
      const freshPayUrl = "/en-US/checkout/pay?payState=fresh-ordinary-state";
      const redirectedUrl = await runForm(
        {
          status,
          freshPayUrl,
          freshPayStateToken: "fresh-ordinary-state",
          expiresAt: "2026-06-01T10:08:00Z",
        },
        { payStateToken: "original-token", submittedCode: "SAVE20" }
      );

      expect(redirectedUrl).toBe(freshPayUrl);
    }
  );

  test("falls back to the original-token pay URL when no replacement is returned", async () => {
    const redirectedUrl = await runForm(
      { status: "unavailable", reason: "code" },
      { payStateToken: "original-token" }
    );

    expect(redirectedUrl).toContain("payState=original-token");
    expect(redirectedUrl).toContain("discountCodeError=unavailable");
    expect(redirectedUrl).toContain("discountCodeErrorId=");
  });

  test.each([
    [{ status: "unavailable", reason: "code" }, "unavailable"],
    [{ status: "unavailable", reason: "code_already_applied" }, "unavailable"],
    [{ status: "unavailable", reason: "provider" }, "not-checked"],
    [{ status: "unavailable", reason: "price_review_pending" }, "not-checked"],
    [
      {
        status: "unavailable",
        reason: "checkout",
        checkoutReason: "payment_in_progress",
      },
      "payment-in-progress",
    ],
    [
      { status: "unavailable", reason: "checkout", checkoutReason: "expired" },
      "not-checked",
    ],
  ] as const)(
    "routes an unavailable result back saying whether the code was checked: %o",
    async (result, discountCodeError) => {
      const redirectedUrl = await runForm(result, {
        payStateToken: "original-token",
      });
      const url = new URL(redirectedUrl, "https://deskohub.test");

      expect(url.pathname).toBe("/en-US/checkout/pay");
      expect([...url.searchParams.keys()]).toEqual([
        payStateTokenQueryParam,
        "discountCodeError",
        "discountCodeErrorId",
      ]);
      expect(url.searchParams.get(payStateTokenQueryParam)).toBe(
        "original-token"
      );
      expect(url.searchParams.get("discountCodeError")).toBe(discountCodeError);
      expect(url.searchParams.get("discountCodeErrorId")).toBeTruthy();
    }
  );

  test("routes an automated request back to the Pay path with its error", async () => {
    const redirectedUrl = await runForm(
      { status: "automated_request" },
      { payStateToken: "original-token" }
    );
    const url = new URL(redirectedUrl, "https://deskohub.test");

    expect(url.pathname).toBe("/en-US/checkout/pay");
    expect(url.searchParams.get(payStateTokenQueryParam)).toBe(
      "original-token"
    );
    expect(url.searchParams.get("discountCodeError")).toBe("automated-request");
    expect(url.searchParams.get("discountCodeErrorId")).toBeTruthy();
  });

  test.each([
    ["already_attributed", "referral-already-attributed"],
    ["ineligible", "referral-ineligible"],
  ] as const)(
    "routes the %s referral rejection to its explained field error",
    async (status, discountCodeError) => {
      const redirectedUrl = await runForm(
        { status },
        { payStateToken: "original-token", submittedCode: "RFL12345" }
      );
      const url = new URL(redirectedUrl, "https://deskohub.test");

      expect(url.pathname).toBe("/en-US/checkout/pay");
      expect(url.searchParams.get(payStateTokenQueryParam)).toBe(
        "original-token"
      );
      expect(url.searchParams.get("discountCodeError")).toBe(discountCodeError);
      expect(url.searchParams.get("discountCodeErrorId")).toBeTruthy();
      expect(url.searchParams.has("referralApplied")).toBe(false);
      expect(redirectedUrl).not.toContain("RFL12345");
    }
  );

  test("never redirects off-site when the action is invoked with a tampered locale", async () => {
    const redirectedUrl = await runForm(
      { status: "unavailable", reason: "code" },
      { locale: "/evil.example", payStateToken: "original-token" }
    );

    expect(redirectedUrl.startsWith("//")).toBe(false);
    expect(redirectedUrl).not.toContain("evil.example");
    expect(redirectedUrl).toMatch(/^\/[a-z]{2}(-[A-Z]{2})?\/checkout\/pay\?/);
  });

  test("routes a submission the action returned no result for back as not checked", async () => {
    const redirectedUrl = await runForm(undefined, {
      payStateToken: "original-token",
    });
    const url = new URL(redirectedUrl, "https://deskohub.test");

    expect(url.pathname).toBe("/en-US/checkout/pay");
    expect(url.searchParams.get(payStateTokenQueryParam)).toBe(
      "original-token"
    );
    expect(url.searchParams.get("discountCodeError")).toBe("not-checked");
  });

  test("redirects an accepted referral to its replacement as is when the marker can't be added", async () => {
    const freshPayUrl = "/cs-CZ/checkout/pay?payState=fresh-referral-state";

    const redirectedUrl = await runForm(
      {
        status: "accepted",
        freshPayUrl,
        freshPayStateToken: "fresh-referral-state",
        expiresAt: "2026-06-01T10:08:00Z",
      },
      { payStateToken: "original-token", submittedCode: "RFL12345" }
    );

    expect(redirectedUrl).toBe(freshPayUrl);
  });

  test.each([
    { status: "unavailable", reason: "code" },
    { status: "unavailable", reason: "provider" },
  ] as const)(
    "redirects an unavailable result that carries a replacement to it: %o",
    async (unavailable) => {
      const freshPayUrl = "/en-US/checkout/pay?payState=requested-intent";

      const redirectedUrl = await runForm(
        {
          ...unavailable,
          freshPayUrl,
          freshPayStateToken: "requested-intent",
          expiresAt: "2026-06-01T10:08:00Z",
        },
        { payStateToken: "original-token" }
      );

      expect(redirectedUrl).toBe(freshPayUrl);
    }
  );

  test("submits the typed code, or an empty one when the field isn't text", async () => {
    await runForm(
      { status: "unavailable", reason: "code" },
      { payStateToken: "original-token", submittedCode: " save20 " }
    );
    const [typed] = actionInputs;
    await runForm(
      { status: "unavailable", reason: "code" },
      { payStateToken: "original-token", submittedCode: new Blob(["SAVE20"]) }
    );
    const [uploaded] = actionInputs;

    expect([typed, uploaded]).toEqual([
      {
        locale: "en-US",
        payStateToken: "original-token",
        submittedCode: " save20 ",
      },
      { locale: "en-US", payStateToken: "original-token", submittedCode: "" },
    ]);
  });
});
