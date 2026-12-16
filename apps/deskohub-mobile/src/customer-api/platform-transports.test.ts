import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  consentBannerRevision,
  customerAnalyticsConsentHeader,
} from "@deskohub/workspace-customer-api/consent-banner";
import { Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  CustomerApi,
  CustomerApiTransport,
  CustomerAuthApi,
} from "./customer-api.service";
import {
  nativeCustomerApiTransport,
  webCustomerApiTransport,
} from "./platform-transports";

const apiOrigin = "https://workspace.deskohub.test";
const cookie = "deskohub.session_token=abc";

interface SentRequest {
  readonly url: string;
  readonly credentials: RequestCredentials | undefined;
  readonly headers: Headers;
}

/** A fetch that records what the adapter sends and answers `body`. */
const recordingFetch = (body: unknown) => {
  const sent: SentRequest[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({
      url: String(input),
      credentials: init?.credentials,
      headers: new Headers(init?.headers),
    });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
};

const account = {
  kind: "deletion-pending",
  email: testEmailAddress("customer"),
  deletion: "pending",
  locale: null,
};

const run = <A, E>(
  effect: Effect.Effect<A, E, CustomerApi | CustomerAuthApi>,
  transport: Layer.Layer<CustomerApiTransport>,
  fetch: typeof globalThis.fetch
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(CustomerApi.Default, CustomerAuthApi.Default).pipe(
          Layer.provide(transport),
          Layer.provide(FetchHttpClient.layer)
        )
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch)
    )
  );

const native = nativeCustomerApiTransport({
  apiOrigin,
  readSessionCookie: Effect.succeed(cookie),
});

describe("native customer API transport", () => {
  test("sends the stored cookie without the platform cookie jar or an origin", async () => {
    const { fetch, sent } = recordingFetch(account);

    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      native,
      fetch
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${apiOrigin}/api/customer/account`);
    expect(sent[0]?.credentials).toBe("omit");
    expect(sent[0]?.headers.get("cookie")).toBe(cookie);
    expect(sent[0]?.headers.get("x-deskohub-client")).toBe(
      "workspace-customer-api"
    );
    expect(sent[0]?.headers.has("origin")).toBe(false);
    expect(sent[0]?.headers.has("expo-origin")).toBe(false);
  });

  test("marks Better Auth mutations with the trusted app origin", async () => {
    const { fetch, sent } = recordingFetch({ status: true });

    await run(
      Effect.flatMap(Effect.service(CustomerAuthApi), (auth) =>
        auth.auth.deletePasskey({ payload: { id: "passkey-1" } })
      ),
      native,
      fetch
    );

    expect(sent[0]?.credentials).toBe("omit");
    expect(sent[0]?.headers.get("cookie")).toBe(cookie);
    expect(sent[0]?.headers.get("expo-origin")).toBe("deskohub://");
  });

  test("sends no cookie header while signed out", async () => {
    const { fetch, sent } = recordingFetch(account);

    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      nativeCustomerApiTransport({
        apiOrigin,
        readSessionCookie: Effect.succeed(""),
      }),
      fetch
    );

    expect(sent[0]?.headers.has("cookie")).toBe(false);
    expect(sent[0]?.headers.has(customerAnalyticsConsentHeader)).toBe(false);
  });

  test("conveys only the banner revision header on Customer API requests when consented", async () => {
    const baseline = recordingFetch(account);
    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      native,
      baseline.fetch
    );

    const { fetch, sent } = recordingFetch(account);
    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      nativeCustomerApiTransport({
        apiOrigin,
        readSessionCookie: Effect.succeed(cookie),
        readAnalyticsConsent: Effect.succeed(true),
      }),
      fetch
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]?.credentials).toBe("omit");
    expect(sent[0]?.headers.get("cookie")).toBe(cookie);
    expect(sent[0]?.headers.get("x-deskohub-client")).toBe(
      "workspace-customer-api"
    );
    expect(sent[0]?.headers.get(customerAnalyticsConsentHeader)).toBe(
      String(consentBannerRevision)
    );
    expect([...(sent[0]?.headers.keys() ?? [])].sort()).toEqual(
      [
        ...(baseline.sent[0]?.headers.keys() ?? []),
        customerAnalyticsConsentHeader,
      ].sort()
    );
  });

  test("never sends the consent header while signed out or when reading consent fails", async () => {
    for (const transport of [
      nativeCustomerApiTransport({
        apiOrigin,
        readSessionCookie: Effect.succeed(""),
        readAnalyticsConsent: Effect.succeed(true),
      }),
      nativeCustomerApiTransport({
        apiOrigin,
        readSessionCookie: Effect.succeed(cookie),
        readAnalyticsConsent: Effect.die("unexpected"),
      }),
    ]) {
      const { fetch, sent } = recordingFetch(account);
      await run(
        Effect.flatMap(Effect.service(CustomerApi), (api) =>
          api.account.getAccount({ headers: {} })
        ),
        transport,
        fetch
      );
      expect(sent[0]?.headers.has(customerAnalyticsConsentHeader)).toBe(false);
    }
  });

  test("never sends the consent header on Better Auth requests or unrelated origins", async () => {
    const { fetch, sent } = recordingFetch({ status: true });
    const consentedNative = nativeCustomerApiTransport({
      apiOrigin,
      readSessionCookie: Effect.succeed(cookie),
      readAnalyticsConsent: Effect.succeed(true),
    });

    await run(
      Effect.flatMap(Effect.service(CustomerAuthApi), (auth) =>
        auth.auth.deletePasskey({ payload: { id: "passkey-1" } })
      ),
      consentedNative,
      fetch
    );

    expect(sent[0]?.headers.get("cookie")).toBe(cookie);
    expect(sent[0]?.headers.get("expo-origin")).toBe("deskohub://");
    expect(sent[0]?.headers.has(customerAnalyticsConsentHeader)).toBe(false);

    const otherOrigin = recordingFetch({ ok: true });
    await Effect.runPromise(
      Effect.Do.pipe(
        Effect.bind("transport", () => Effect.service(CustomerApiTransport)),
        Effect.bind("baseClient", () => Effect.service(HttpClient.HttpClient)),
        Effect.flatMap(({ transport, baseClient }) =>
          transport
            .customerApi(baseClient)
            .execute(
              HttpClientRequest.get("https://elsewhere.test/api/customer")
            )
        ),
        Effect.provide(Layer.mergeAll(consentedNative, FetchHttpClient.layer)),
        Effect.provideService(FetchHttpClient.Fetch, otherOrigin.fetch)
      )
    );
    expect(
      otherOrigin.sent[0]?.headers.has(customerAnalyticsConsentHeader)
    ).toBe(false);
    expect(otherOrigin.sent[0]?.headers.has("cookie")).toBe(false);
  });

  test("re-evaluates analytics consent at send time on retry", async () => {
    let consented = true;
    const sent: SentRequest[] = [];
    let attempt = 0;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        url: String(input),
        credentials: init?.credentials,
        headers: new Headers(init?.headers),
      });
      attempt += 1;
      if (attempt === 1) {
        consented = false;
        throw new TypeError("connection reset");
      }
      return new Response(JSON.stringify(account), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      nativeCustomerApiTransport({
        apiOrigin,
        readSessionCookie: Effect.succeed(cookie),
        readAnalyticsConsent: Effect.sync(() => consented),
      }),
      fetch
    );

    expect(sent).toHaveLength(2);
    expect(sent[0]?.headers.get(customerAnalyticsConsentHeader)).toBe(
      String(consentBannerRevision)
    );
    expect(sent[1]?.headers.has(customerAnalyticsConsentHeader)).toBe(false);
  });
});

describe("web customer API transport", () => {
  test("leaves the cookie and origin to the browser", async () => {
    const { fetch, sent } = recordingFetch(account);

    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      webCustomerApiTransport({ apiOrigin }),
      fetch
    );

    expect(sent[0]?.credentials).toBe("same-origin");
    expect(sent[0]?.headers.has("cookie")).toBe(false);
    expect(sent[0]?.headers.has("expo-origin")).toBe(false);
    expect(sent[0]?.headers.has(customerAnalyticsConsentHeader)).toBe(false);
  });

  test("conveys only the banner revision header on Customer API requests when consented", async () => {
    const baseline = recordingFetch(account);
    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      webCustomerApiTransport({ apiOrigin }),
      baseline.fetch
    );

    const { fetch, sent } = recordingFetch(account);
    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      webCustomerApiTransport({
        apiOrigin,
        readAnalyticsConsent: Effect.succeed(true),
      }),
      fetch
    );

    expect(sent[0]?.credentials).toBe("same-origin");
    expect(sent[0]?.headers.has("cookie")).toBe(false);
    expect(sent[0]?.headers.get(customerAnalyticsConsentHeader)).toBe(
      String(consentBannerRevision)
    );
    expect([...(sent[0]?.headers.keys() ?? [])].sort()).toEqual(
      [
        ...(baseline.sent[0]?.headers.keys() ?? []),
        customerAnalyticsConsentHeader,
      ].sort()
    );
  });

  test("keeps the consent header off Better Auth transport, unrelated origins, and failed consent reads", async () => {
    const { fetch, sent } = recordingFetch({ status: true });
    const consentedWeb = webCustomerApiTransport({
      apiOrigin,
      readAnalyticsConsent: Effect.succeed(true),
    });

    await run(
      Effect.flatMap(Effect.service(CustomerAuthApi), (auth) =>
        auth.auth.deletePasskey({ payload: { id: "passkey-1" } })
      ),
      consentedWeb,
      fetch
    );

    expect(sent[0]?.credentials).toBe("same-origin");
    expect(sent[0]?.headers.has(customerAnalyticsConsentHeader)).toBe(false);

    const otherOrigin = recordingFetch({ ok: true });
    await Effect.runPromise(
      Effect.Do.pipe(
        Effect.bind("transport", () => Effect.service(CustomerApiTransport)),
        Effect.bind("baseClient", () => Effect.service(HttpClient.HttpClient)),
        Effect.flatMap(({ transport, baseClient }) =>
          transport
            .customerApi(baseClient)
            .execute(
              HttpClientRequest.get("https://elsewhere.test/api/customer")
            )
        ),
        Effect.provide(Layer.mergeAll(consentedWeb, FetchHttpClient.layer)),
        Effect.provideService(FetchHttpClient.Fetch, otherOrigin.fetch)
      )
    );
    expect(
      otherOrigin.sent[0]?.headers.has(customerAnalyticsConsentHeader)
    ).toBe(false);

    const failedRead = recordingFetch(account);
    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      webCustomerApiTransport({
        apiOrigin,
        readAnalyticsConsent: Effect.die("unexpected"),
      }),
      failedRead.fetch
    );
    expect(
      failedRead.sent[0]?.headers.has(customerAnalyticsConsentHeader)
    ).toBe(false);
  });

  test("re-evaluates analytics consent at send time on retry", async () => {
    let consented = true;
    const sent: SentRequest[] = [];
    let attempt = 0;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        url: String(input),
        credentials: init?.credentials,
        headers: new Headers(init?.headers),
      });
      attempt += 1;
      if (attempt === 1) {
        consented = false;
        throw new TypeError("connection reset");
      }
      return new Response(JSON.stringify(account), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    await run(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.account.getAccount({ headers: {} })
      ),
      webCustomerApiTransport({
        apiOrigin,
        readAnalyticsConsent: Effect.sync(() => consented),
      }),
      fetch
    );

    expect(sent).toHaveLength(2);
    expect(sent[0]?.headers.get(customerAnalyticsConsentHeader)).toBe(
      String(consentBannerRevision)
    );
    expect(sent[1]?.headers.has(customerAnalyticsConsentHeader)).toBe(false);
  });
});
