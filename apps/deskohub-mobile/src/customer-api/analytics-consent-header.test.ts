import { describe, expect, test } from "bun:test";
import {
  consentBannerRevision,
  customerAnalyticsConsentHeader,
} from "@deskohub/workspace-customer-api/consent-banner";
import { Effect } from "effect";
import { HttpClientRequest } from "effect/http";
import { nativeReturnUri } from "../auth/auth-callback";
import type { NativeHandoffRequest } from "../auth/native-handoff-request";
import { createAccountConsentCheck } from "../consent/account-consent-check";
import type { StoredConsent } from "../consent/analytics-consent";
import {
  consentAnalyticsGate,
  nativeHandoffAnalyticsGate,
} from "../consent/analytics-gate";
import { consentCookieName } from "../consent/consent-cookie";
import { makeFakeDeviceConsent } from "../consent/testing/fake-device-consent";
import { eventually } from "../testing/eventually";
import {
  type AnalyticsConsentSessionSnapshot,
  customerAnalyticsConsentValue,
  isNativeAnalyticsConsentedForAccount,
  isWebAnalyticsConsentedForAccount,
  readNativeAnalyticsConsent,
  readWebAnalyticsConsent,
  withAnalyticsConsent,
} from "./analytics-consent-header";
import { CustomerAccountScope } from "./customer-api.service";

const apiOrigin = "https://workspace.deskohub.test";
const decidedAt = "2026-11-01T08:00:00.000Z";

const nativeGrant: StoredConsent = {
  kind: "decided",
  categories: ["necessary", "analytics"],
  decidedAt,
  locale: "en-US",
};

const nativeDecline: StoredConsent = {
  kind: "decided",
  categories: ["necessary"],
  decidedAt,
  locale: "en-US",
};

const signedInSession = (
  accountId: string
): AnalyticsConsentSessionSnapshot => ({
  data: { user: { id: accountId } },
  isPending: false,
});

const cookieFor = (
  categories: readonly string[],
  revision: unknown = consentBannerRevision
) =>
  `${consentCookieName}=${encodeURIComponent(
    JSON.stringify({ categories, revision })
  )}`;

const handoffRequest = (
  analytics?: NativeHandoffRequest["analytics"]
): NativeHandoffRequest => ({
  codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  state: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  returnUri: nativeReturnUri,
  reauthenticate: false,
  ...(analytics === undefined ? {} : { analytics }),
});

describe("withAnalyticsConsent", () => {
  test("sets only the revision value for relative paths and the exact API origin", () => {
    const relative = withAnalyticsConsent(
      apiOrigin,
      true
    )(HttpClientRequest.get("/api/customer/account"));
    const absolute = withAnalyticsConsent(
      apiOrigin,
      true
    )(HttpClientRequest.get(`${apiOrigin}/api/customer/account/saved-cards`));

    expect(relative.headers[customerAnalyticsConsentHeader]).toBe(
      String(consentBannerRevision)
    );
    expect(absolute.headers[customerAnalyticsConsentHeader]).toBe(
      customerAnalyticsConsentValue
    );
    expect(Object.keys(relative.headers)).toEqual([
      customerAnalyticsConsentHeader,
    ]);
  });

  test("omits and strips the header for unrelated origins, look-alike hosts, scheme/port mismatches, and protocol-relative URLs", () => {
    const attach = withAnalyticsConsent(apiOrigin, true);
    const urls = [
      "https://elsewhere.test/api/customer/account",
      "https://workspace.deskohub.test.evil.test/api/customer/account",
      "http://workspace.deskohub.test/api/customer/account",
      "https://workspace.deskohub.test:8443/api/customer/account",
      "//elsewhere.test/api/customer/account",
    ];
    for (const url of urls) {
      const preTagged = HttpClientRequest.setHeader(
        HttpClientRequest.get(url),
        customerAnalyticsConsentHeader,
        String(consentBannerRevision)
      );
      expect(
        attach(preTagged).headers[customerAnalyticsConsentHeader]
      ).toBeUndefined();
    }
  });

  test("strips any pre-existing header when consent is absent", () => {
    const preTagged = HttpClientRequest.setHeader(
      HttpClientRequest.get("/api/customer/account"),
      customerAnalyticsConsentHeader,
      String(consentBannerRevision)
    );
    expect(
      withAnalyticsConsent(apiOrigin, false)(preTagged).headers[
        customerAnalyticsConsentHeader
      ]
    ).toBeUndefined();
  });
});

describe("native analytics consent evaluation", () => {
  test("conveys consent only when signed in, granted, valid, and settled for the same account", () => {
    const device = makeFakeDeviceConsent({
      stored: nativeGrant,
      accountId: "acc-1",
    });
    device.check.settle("acc-1", nativeGrant);

    expect(
      isNativeAnalyticsConsentedForAccount(
        {
          consent: () => device.consent,
          gate: () => consentAnalyticsGate(device.consent),
          accountCheck: () => device.check,
          readSession: () => signedInSession("acc-1"),
        },
        "acc-1"
      )
    ).toBe(true);
  });

  test("stays absent while held on launch, foreground recheck, or a newer local choice", () => {
    const device = makeFakeDeviceConsent({
      stored: nativeGrant,
      accountId: "acc-1",
    });
    const input = {
      consent: () => device.consent,
      gate: () => consentAnalyticsGate(device.consent),
      accountCheck: () => device.check,
      readSession: () => signedInSession("acc-1"),
    };

    // Initial hold before first sync settles.
    expect(isNativeAnalyticsConsentedForAccount(input, "acc-1")).toBe(false);

    device.check.settle("acc-1", nativeGrant);
    expect(isNativeAnalyticsConsentedForAccount(input, "acc-1")).toBe(true);

    // Foreground recheck puts the account back on hold.
    device.check.recheck();
    expect(isNativeAnalyticsConsentedForAccount(input, "acc-1")).toBe(false);

    // Re-settling restores consent.
    device.check.settle("acc-1", nativeGrant);
    expect(isNativeAnalyticsConsentedForAccount(input, "acc-1")).toBe(true);

    // A new choice makes the earlier settled check stale until synced.
    device.consent.deny();
    expect(isNativeAnalyticsConsentedForAccount(input, "acc-1")).toBe(false);
  });

  test("stays absent while undecided, loading, withdrawn, or holding an invalid native record", async () => {
    const loading = makeFakeDeviceConsent({
      stored: nativeGrant,
      accountId: "acc-1",
      loadLater: true,
    });
    expect(
      isNativeAnalyticsConsentedForAccount(
        {
          consent: () => loading.consent,
          gate: () => consentAnalyticsGate(loading.consent),
          accountCheck: () => loading.check,
          readSession: () => signedInSession("acc-1"),
        },
        "acc-1"
      )
    ).toBe(false);

    for (const stored of [
      { kind: "undecided" } satisfies StoredConsent,
      nativeDecline,
      // Malformed record without a decision timestamp.
      {
        kind: "decided",
        categories: ["necessary", "analytics"],
      } satisfies StoredConsent,
      // Malformed record with a non-ISO decision timestamp.
      {
        kind: "decided",
        categories: ["necessary", "analytics"],
        decidedAt: "not-a-date",
      } satisfies StoredConsent,
    ]) {
      const device = makeFakeDeviceConsent({ stored, accountId: "acc-1" });
      device.check.settle("acc-1", stored);
      expect(
        isNativeAnalyticsConsentedForAccount(
          {
            consent: () => device.consent,
            gate: () => consentAnalyticsGate(device.consent),
            accountCheck: () => device.check,
            readSession: () => signedInSession("acc-1"),
          },
          "acc-1"
        )
      ).toBe(false);
    }
  });

  test("stays absent while anonymous, pending session, or targeting another account", async () => {
    const device = makeFakeDeviceConsent({
      stored: nativeGrant,
      accountId: "acc-1",
    });
    device.check.settle("acc-1", nativeGrant);
    const base = {
      consent: () => device.consent,
      gate: () => consentAnalyticsGate(device.consent),
      accountCheck: () => device.check,
    };

    // Pending or signed-out session.
    expect(
      isNativeAnalyticsConsentedForAccount(
        { ...base, readSession: () => undefined },
        "acc-1"
      )
    ).toBe(false);
    expect(
      isNativeAnalyticsConsentedForAccount(
        { ...base, readSession: () => ({ data: null, isPending: true }) },
        "acc-1"
      )
    ).toBe(false);
    expect(
      isNativeAnalyticsConsentedForAccount(
        {
          ...base,
          readSession: () => ({
            data: { user: { id: "acc-1" } },
            isPending: true,
          }),
        },
        "acc-1"
      )
    ).toBe(false);
    expect(
      isNativeAnalyticsConsentedForAccount(
        { ...base, readSession: () => ({ data: null, isPending: false }) },
        "acc-1"
      )
    ).toBe(false);

    // Mismatched scope or account check following another account.
    expect(
      isNativeAnalyticsConsentedForAccount(
        { ...base, readSession: () => signedInSession("acc-1") },
        "acc-2"
      )
    ).toBe(false);
    expect(
      isNativeAnalyticsConsentedForAccount(
        { ...base, readSession: () => signedInSession("acc-1") },
        ""
      )
    ).toBe(false);
    expect(
      isNativeAnalyticsConsentedForAccount(
        { ...base, readSession: () => signedInSession("acc-2") },
        "acc-2"
      )
    ).toBe(false);

    // Account check switches to another account or signed out.
    const otherCheck = createAccountConsentCheck(device.consent.current);
    otherCheck.follow("acc-2");
    otherCheck.settle("acc-2", nativeGrant);
    expect(
      isNativeAnalyticsConsentedForAccount(
        {
          ...base,
          accountCheck: () => otherCheck,
          readSession: () => signedInSession("acc-1"),
        },
        "acc-1"
      )
    ).toBe(false);

    // Reads CustomerAccountScope from Effect context and fails closed on mismatch or throw.
    const mismatched = await Effect.runPromise(
      readNativeAnalyticsConsent({
        ...base,
        readSession: () => signedInSession("acc-1"),
      }).pipe(
        Effect.provideService(CustomerAccountScope, {
          accountId: "acc-other",
          apiOrigin,
          sessionStartedAt: 0,
        })
      )
    );
    expect(mismatched).toBe(false);

    const threw = await Effect.runPromise(
      readNativeAnalyticsConsent({
        ...base,
        readSession: () => {
          throw new Error("boom");
        },
      })
    );
    expect(threw).toBe(false);
  });
});

describe("web analytics consent evaluation", () => {
  test("conveys consent only when signed in, the web gate grants, and the live cookie matches the current revision", () => {
    const device = makeFakeDeviceConsent({
      stored: nativeGrant,
      accountId: "acc-1",
    });
    const gate = consentAnalyticsGate(device.consent);

    expect(
      isWebAnalyticsConsentedForAccount(
        {
          gate: () => gate,
          readCookie: () => cookieFor(["necessary", "analytics"]),
          readSession: () => signedInSession("acc-1"),
        },
        "acc-1"
      )
    ).toBe(true);
  });

  test("stays absent for stale revisions, invalid cookies, withdrawn cookies, or missing cookies", () => {
    const device = makeFakeDeviceConsent({
      stored: nativeGrant,
      accountId: "acc-1",
    });
    const gate = consentAnalyticsGate(device.consent);

    for (const cookie of [
      undefined,
      "",
      cookieFor(["necessary"]),
      cookieFor(["necessary", "analytics"], consentBannerRevision + 1),
      `${consentCookieName}=${encodeURIComponent(
        JSON.stringify({ categories: ["necessary", "analytics"] })
      )}`,
      `${consentCookieName}=not-json`,
      `${consentCookieName}=${encodeURIComponent(JSON.stringify({ categories: ["analytics", "unknown"], revision: consentBannerRevision }))}`,
      // Multiple copies where one lacks analytics or has a stale revision.
      `${cookieFor(["necessary", "analytics"])}; ${cookieFor(["necessary"])}`,
      `${cookieFor(["necessary", "analytics"])}; ${cookieFor(["necessary", "analytics"], 0)}`,
    ]) {
      expect(
        isWebAnalyticsConsentedForAccount(
          {
            gate: () => gate,
            readCookie: () => cookie,
            readSession: () => signedInSession("acc-1"),
          },
          "acc-1"
        )
      ).toBe(false);
    }
  });

  test("honors the native handoff web analytics gate without turning consent on", async () => {
    const siteGrant: StoredConsent = {
      kind: "decided",
      categories: ["necessary", "analytics"],
    };

    // Opened by native app without a carried answer: site cookie must NOT turn consent on.
    const unanswered = makeFakeDeviceConsent({
      stored: siteGrant,
      accountId: "acc-1",
    });
    const unansweredGate = nativeHandoffAnalyticsGate(
      unanswered.consent,
      handoffRequest()
    );
    expect(
      isWebAnalyticsConsentedForAccount(
        {
          gate: () => unansweredGate,
          readCookie: () => cookieFor(["necessary", "analytics"]),
          readSession: () => signedInSession("acc-1"),
        },
        "acc-1"
      )
    ).toBe(false);
    expect(unanswered.writes).toEqual([]);

    // Opened by native app with a carried grant: stays absent while applying ("loading").
    const carried = makeFakeDeviceConsent({
      stored: { kind: "undecided" },
      accountId: "acc-1",
      loadLater: true,
    });
    const carriedGate = nativeHandoffAnalyticsGate(
      carried.consent,
      handoffRequest({ granted: true, decidedAt })
    );
    expect(carriedGate.status()).toBe("loading");
    expect(
      isWebAnalyticsConsentedForAccount(
        {
          gate: () => carriedGate,
          readCookie: () => cookieFor(["necessary", "analytics"]),
          readSession: () => signedInSession("acc-1"),
        },
        "acc-1"
      )
    ).toBe(false);

    carried.load();
    await Effect.runPromise(
      eventually(() => carriedGate.status() === "granted")
    );
    expect(
      isWebAnalyticsConsentedForAccount(
        {
          gate: () => carriedGate,
          readCookie: () => cookieFor(["necessary", "analytics"]),
          readSession: () => signedInSession("acc-1"),
        },
        "acc-1"
      )
    ).toBe(true);
  });

  test("stays absent while anonymous, pending session, other account, or failing", async () => {
    const device = makeFakeDeviceConsent({
      stored: nativeGrant,
      accountId: "acc-1",
    });
    const gate = consentAnalyticsGate(device.consent);
    const cookie = cookieFor(["necessary", "analytics"]);

    expect(
      isWebAnalyticsConsentedForAccount(
        {
          gate: () => gate,
          readCookie: () => cookie,
          readSession: () => ({ data: null, isPending: false }),
        },
        "acc-1"
      )
    ).toBe(false);
    expect(
      isWebAnalyticsConsentedForAccount(
        {
          gate: () => gate,
          readCookie: () => cookie,
          readSession: () => ({ data: null, isPending: true }),
        },
        "acc-1"
      )
    ).toBe(false);

    const mismatched = await Effect.runPromise(
      readWebAnalyticsConsent({
        gate: () => gate,
        readCookie: () => cookie,
        readSession: () => signedInSession("acc-1"),
      }).pipe(
        Effect.provideService(CustomerAccountScope, {
          accountId: "acc-2",
          apiOrigin,
          sessionStartedAt: 0,
        })
      )
    );
    expect(mismatched).toBe(false);

    const threw = await Effect.runPromise(
      readWebAnalyticsConsent({
        gate: () => gate,
        readCookie: () => {
          throw new Error("boom");
        },
        readSession: () => signedInSession("acc-1"),
      })
    );
    expect(threw).toBe(false);
  });
});
