import "@/shared/testing/workspace-test-env";

import { beforeEach, expect, mock, test } from "bun:test";
import {
  Caller,
  CheckoutRpcs,
  PayStateRejected,
  WorkspaceRpcSerialization,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, type Schema } from "effect";
import { RpcServer } from "effect/rpc";
import { monitorWebsiteProviders } from "@/features/administration/website-providers.test-utils";
import { payStateTokenQueryParam } from "@/features/checkout/backend/checkout/pay-state";
import { sharedReferralCodeRememberedDays } from "@/features/referrals/program";
import {
  referralCodeCookieName,
  type setReferralCodeCookie,
} from "@/features/referrals/referral-code-cookie";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { previewCallerLayer } from "@/shared/rpc/preview-frontend-startup.test-utils";
import {
  publicApiPreviews,
  runInInstalledPreview,
} from "@/shared/rpc/preview-public-inventory.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

mock.module("server-only", () => ({}));
const browser = await mockWorkspaceActionRequest({ botId: "human" });

type CookieOptions = Parameters<
  Parameters<typeof setReferralCodeCookie>[0]["set"]
>[2];

/** The browser's cookie writes with the attributes Next.js would send. */
const cookieWrites: Array<{
  readonly name: string;
  readonly value: string;
  readonly options: CookieOptions;
}> = [];
let cookiesWritable = true;
let forwardedProtocol = "https";
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () =>
    new Headers({
      referer: "https://deskohub.test/en-US/checkout/pay",
      "x-forwarded-proto": forwardedProtocol,
    }),
  cookies: async () => ({
    get: () => undefined,
    getAll: () => [],
    has: () => false,
    set: (name: string, value: string, options: CookieOptions) => {
      if (!cookiesWritable) throw new Error("Cookies can't be written here.");
      cookieWrites.push({ name, value, options });
    },
  }),
}));
const updatedTags: string[] = [];
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  updateTag: (tag: string) => updatedTags.push(tag),
}));

let released = true;
let releaseReads = 0;
mock.module("@/features/referrals/referral-release-gate.server", () => ({
  ReferralReleaseGateRequest: ReferralReleaseGate.fromEvaluation(
    Effect.sync(() => {
      releaseReads += 1;
      return released;
    })
  ),
}));
const expectNoWebsiteProviders = await monitorWebsiteProviders();

const { applyDiscountCodeForm } = await import("./apply-discount-code");

const referralCode = "RFL12345";
const payStateToken = "synthetic-pay-state";
const replacement = {
  freshPayUrl: "/en-US/checkout/pay?payState=synthetic-replacement",
  freshPayStateToken: "synthetic-replacement",
  expiresAt: "2099-06-01T10:08:00Z",
};
const openPreview = publicApiPreviews();
const unused = () => Effect.die("unexpected checkout RPC");

/** An installed website whose own API answers every code with `answer`. */
const open = async (
  answer: Effect.Effect<Schema.JsonObject, PayStateRejected>,
  target: typeof own = own
) => {
  const requests: Array<{
    readonly payStateToken: string;
    readonly submittedCode: string;
    readonly locale: string;
  }> = [];
  const handlers = CheckoutRpcs.toLayer({
    "Checkout.submitReservation": unused,
    "Checkout.continueReservationPayment": unused,
    "Checkout.preparePaymentRetry": unused,
    "Checkout.authorizeMockPayment": unused,
    "Checkout.decideMockPayment": unused,
    "Checkout.processMockPaymentWebhook": unused,
    "Checkout.processNexiWebhook": unused,
    "Checkout.reopenPaymentPage": unused,
    "Checkout.preparePayState": unused,
    "Checkout.openPayState": unused,
    "Checkout.reissuePayState": unused,
    "Checkout.clearDiscountCode": unused,
    "Checkout.paymentReturnDestination": unused,
    "Checkout.statusPage": unused,
    "Checkout.refreshReservationStatus": unused,
    "Checkout.applyDiscountCode": (payload) =>
      Effect.gen(function* () {
        const { locale } = yield* Caller;
        requests.push({ ...payload, locale });
        return {
          result: yield* answer,
          invalidated: [workspaceCacheTag(workspaceCacheTags.reservations)],
        };
      }),
  });
  const preview = await openPreview(target, (path) =>
    RpcServer.layerHttp({
      group: CheckoutRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(previewCallerLayer, handlers, WorkspaceRpcSerialization)
      )
    )
  );
  return { preview, requests };
};

/**
 * Submits the form on the installed website and returns where it leads. The
 * website never opens its own database or Dotypos for it.
 */
const submit = async (
  { preview }: Awaited<ReturnType<typeof open>>,
  submittedCode = referralCode
) => {
  const formData = new FormData();
  formData.set("submittedCode", submittedCode);
  const outcome = await runInInstalledPreview(
    preview,
    "/en-US/checkout/pay",
    () =>
      pageOutcome(() => applyDiscountCodeForm("en-US", payStateToken, formData))
  );
  expectNoWebsiteProviders();
  if (outcome.kind !== "redirect") throw new Error("Expected a redirect");
  return new URL(outcome.location, "https://deskohub.test");
};

const rememberedCookie = {
  name: referralCodeCookieName,
  value: referralCode,
  options: {
    path: "/",
    sameSite: "lax",
    secure: true,
    maxAge: sharedReferralCodeRememberedDays * 24 * 60 * 60,
    httpOnly: false,
  },
} as const;

beforeEach(() => {
  browser.reset();
  cookieWrites.length = 0;
  updatedTags.length = 0;
  cookiesWritable = true;
  forwardedProtocol = "https";
  released = true;
  releaseReads = 0;
});

test.each(["accepted", "already_accepted"] as const)(
  "remembers a code its own API answered %s without opening a website provider",
  async (status) => {
    const site = await open(Effect.succeed({ status, ...replacement }));
    const other = await open(Effect.die("unexpected sibling call"), sibling);

    const url = await submit(site, ` ${referralCode.toLowerCase()} `);

    expect(url.searchParams.get(payStateTokenQueryParam)).toBe(
      replacement.freshPayStateToken
    );
    expect(url.searchParams.get("referralApplied")).toBe("1");
    expect(site.requests).toEqual([
      {
        payStateToken,
        submittedCode: ` ${referralCode.toLowerCase()} `,
        locale: "en-US",
      },
    ]);
    expect(other.requests).toEqual([]);
    expect(cookieWrites).toEqual([rememberedCookie]);
    expect(releaseReads).toBe(1);
    expect(updatedTags).toEqual([workspaceCacheTags.reservations]);
    expect(browser.checkBotId).toHaveBeenCalledTimes(1);
  }
);

test("writes an insecure cookie only for a request served over http", async () => {
  forwardedProtocol = "http";
  const site = await open(
    Effect.succeed({ status: "accepted", ...replacement })
  );

  await submit(site);

  expect(cookieWrites).toEqual([
    {
      ...rememberedCookie,
      options: { ...rememberedCookie.options, secure: false },
    },
  ]);
});

test("keeps an accepted referral but remembers nothing while the program is withheld", async () => {
  released = false;
  const site = await open(
    Effect.succeed({ status: "accepted", ...replacement })
  );

  const url = await submit(site);

  expect(url.searchParams.get("referralApplied")).toBe("1");
  expect(releaseReads).toBe(1);
  expect(cookieWrites).toEqual([]);
});

test("remembers nothing for an accepted answer to a malformed code", async () => {
  const site = await open(
    Effect.succeed({ status: "accepted", ...replacement })
  );

  await submit(site, "not a code");

  expect(site.requests).toHaveLength(1);
  expect(cookieWrites).toEqual([]);
  expect(releaseReads).toBe(0);
});

test("keeps an accepted referral whose cookie can't be written", async () => {
  cookiesWritable = false;
  const site = await open(
    Effect.succeed({ status: "accepted", ...replacement })
  );

  const url = await submit(site);

  expect(url.searchParams.get(payStateTokenQueryParam)).toBe(
    replacement.freshPayStateToken
  );
  expect(url.searchParams.get("referralApplied")).toBe("1");
  expect(cookieWrites).toEqual([]);
});

const unrememberedAnswers: ReadonlyArray<{
  readonly answer: Schema.JsonObject;
  readonly error: string | null;
}> = [
  { answer: { status: "applied", ...replacement }, error: null },
  { answer: { status: "pricing_changed", ...replacement }, error: null },
  {
    answer: { status: "already_attributed" },
    error: "referral-already-attributed",
  },
  { answer: { status: "ineligible" }, error: "referral-ineligible" },
  { answer: { status: "unavailable", reason: "code" }, error: "unavailable" },
  {
    answer: { status: "unavailable", reason: "provider" },
    error: "not-checked",
  },
  { answer: { status: "synthetic-unknown-status" }, error: "not-checked" },
];

test.each(unrememberedAnswers)(
  "remembers nothing when its API answers $answer.status",
  async ({ answer, error }) => {
    const site = await open(Effect.succeed(answer));

    const url = await submit(site);

    expect(url.searchParams.get("discountCodeError")).toBe(error);
    expect(url.searchParams.has("referralApplied")).toBe(false);
    expect(site.requests).toHaveLength(1);
    expect(updatedTags).toEqual([workspaceCacheTags.reservations]);
    expect(cookieWrites).toEqual([]);
    expect(releaseReads).toBe(0);
  }
);

test("remembers nothing when its API refuses the Pay state", async () => {
  const site = await open(Effect.fail(new PayStateRejected()));

  const url = await submit(site);

  expect(url.searchParams.get("discountCodeError")).toBe("not-checked");
  expect(site.requests).toHaveLength(1);
  expect(updatedTags).toEqual([]);
  expect(cookieWrites).toEqual([]);
  expect(releaseReads).toBe(0);
});

test("asks no API about a code a bot submitted", async () => {
  browser.checkBotId.mockImplementation(() =>
    Promise.resolve({
      isHuman: false,
      isBot: true,
      isVerifiedBot: false,
      verifiedBotName: undefined,
      verifiedBotCategory: undefined,
      bypassed: false,
      classificationReason: undefined,
    })
  );
  const site = await open(Effect.die("unexpected call"));

  const url = await submit(site);

  expect(url.searchParams.get("discountCodeError")).toBe("automated-request");
  expect(site.requests).toEqual([]);
  expect(cookieWrites).toEqual([]);
  expect(releaseReads).toBe(0);
});
