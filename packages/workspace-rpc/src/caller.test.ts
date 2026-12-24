import { describe, expect, test } from "bun:test";
import { Effect, Option, Result, Schema } from "effect";
import { Headers } from "effect/http";
import {
  CallerHeaders,
  decodeCallerHeaders,
  encodeCallerHeaders,
  InvalidCallerHeaders,
} from "./caller";
import { allowlistCallerCookies } from "./caller-cookies";
import { correlationIdHeader } from "./correlation";

const correlationId = "72823c14-d2de-4a19-94ec-8b70ad590242";
const userAgent = "Mozilla/5.0 (KHTML, like Gecko)";
const wireUserAgent = Buffer.from(userAgent).toString("base64url");
const headers = Headers.fromInput({
  [correlationIdHeader]: correlationId,
  "x-deskohub-locale": "cs-CZ",
});

test("carries the request's Signature-Agent, commas and all", async () => {
  const caller = {
    correlationId,
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.some(userAgent),
    signatureAgent: 'sig1="https://chatgpt.com", sig2="https://example.test"',
  } as const;

  expect(
    await Effect.runPromise(
      Effect.flatMap(encodeCallerHeaders(caller), decodeCallerHeaders)
    )
  ).toEqual(caller);
});

describe("caller header decoding", () => {
  test("decodes the anonymous caller and ignores ambient HTTP headers", async () => {
    const caller = await Effect.runPromise(
      decodeCallerHeaders(
        Headers.merge(
          headers,
          Headers.fromInput({
            "x-deskohub-client-address": "2001:db8::42",
            "x-deskohub-user-agent": wireUserAgent,
            "x-forwarded-for": "192.0.2.60",
            "user-agent": "transport-agent",
          })
        )
      )
    );

    expect(caller).toEqual({
      correlationId,
      locale: "cs-CZ",
      clientAddress: Option.some("2001:db8::42"),
      userAgent: Option.some(userAgent),
    });
    expect(await Effect.runPromise(decodeCallerHeaders(headers))).toEqual({
      correlationId,
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
    });
  });

  for (const [name, value] of [
    [correlationIdHeader, correlationId],
    ["x-deskohub-locale", "cs-CZ"],
    ["x-deskohub-client-address", "192.0.2.60"],
    ["x-deskohub-user-agent", wireUserAgent],
  ]) {
    if (!name || !value) throw new Error("Invalid test headers");
    test(`rejects a repeated ${name} merged by Effect`, async () => {
      const otherHeaders = Headers.remove(headers, name);
      const merged = Headers.fromInput([
        ...Object.entries(otherHeaders),
        [name, value],
        [name.toUpperCase(), value],
      ]);
      expect(
        await Effect.runPromise(Effect.flip(decodeCallerHeaders(merged)))
      ).toBeInstanceOf(InvalidCallerHeaders);
    });
  }

  test("rejects malformed caller header values", async () => {
    for (const invalid of [
      Headers.set(headers, "x-deskohub-client-address", "192.0.2.1:81"),
      Headers.set(headers, correlationIdHeader, "caller"),
      Headers.set(headers, "x-deskohub-locale", "xx-XX"),
      Headers.remove(headers, correlationIdHeader),
      Headers.set(headers, "x-deskohub-user-agent", userAgent),
      Headers.set(headers, "x-deskohub-user-agent", "b2sA"),
      Headers.set(headers, "x-deskohub-user-agent", "dGVzdA0KdGVzdA"),
      Headers.set(
        headers,
        "x-deskohub-user-agent",
        Buffer.from("a".repeat(2049)).toString("base64url")
      ),
    ]) {
      expect(
        await Effect.runPromise(Effect.flip(decodeCallerHeaders(invalid)))
      ).toBeInstanceOf(InvalidCallerHeaders);
    }
  });

  test("rejects an oversized encoded user-agent before decoding it", () => {
    const decoded = Schema.decodeUnknownResult(CallerHeaders)(
      Headers.set(headers, "x-deskohub-user-agent", "A".repeat(8196))
    );
    if (Result.isSuccess(decoded))
      throw new Error("Expected an invalid wire header");
    expect(decoded.failure.message).toContain("a length of at most 8192");
  });
});

test("forwards only scoped cookies and rejects merged transport cookies", async () => {
  const session = "__Secure-better-auth.session_token=synthetic";
  const challenge = "better-auth.better-auth-passkey=synthetic";
  const pending = "__Host-workspace-marketing-pending=synthetic";
  const consent = "cc_cookie=synthetic";
  const cookie = [
    session,
    challenge,
    pending,
    consent,
    "unrelated=synthetic",
  ].join("; ");
  expect(allowlistCallerCookies(cookie, "better-auth")).toBe(
    `${session}; ${challenge}; ${consent}`
  );
  const encoded = await Effect.runPromise(
    encodeCallerHeaders({
      correlationId,
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie,
    })
  );
  expect(allowlistCallerCookies(cookie, "customer")).toBe(session);
  const decoded = await Effect.runPromise(decodeCallerHeaders(encoded));
  expect(decoded.cookie).toBe(`${session}; ${pending}`);
  expect(
    await Effect.runPromise(
      Effect.flip(
        decodeCallerHeaders(
          Headers.set(headers, "cookie", `${session}, ${session}`)
        )
      )
    )
  ).toBeInstanceOf(InvalidCallerHeaders);
});

describe("the caller's analytics consent", () => {
  const consentHeader = "x-deskohub-visitor-analytics";
  const caller = {
    correlationId,
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
  } as const;

  test.each([
    ["a consenting device without an identifier", {}],
    ["a consenting visitor", { visitorId: "synthetic,visitor;1 ě" }],
  ])("carries %s", async (_name, analyticsConsent) => {
    const encoded = await Effect.runPromise(
      encodeCallerHeaders({ ...caller, analyticsConsent })
    );
    expect(encoded[consentHeader]).toBeDefined();
    const decoded = await Effect.runPromise(decodeCallerHeaders(encoded));
    expect(decoded.analyticsConsent).toEqual(analyticsConsent);
  });

  test("travels beside the agent's name", async () => {
    const both = {
      ...caller,
      signatureAgent: '"https://agent.example.test"',
      analyticsConsent: { visitorId: "synthetic-visitor" },
    };
    expect(
      await Effect.runPromise(
        Effect.flatMap(encodeCallerHeaders(both), decodeCallerHeaders)
      )
    ).toEqual(both);
  });

  test("is absent unless the device consented", async () => {
    const encoded = await Effect.runPromise(encodeCallerHeaders(caller));
    expect(encoded).not.toHaveProperty(consentHeader);
    expect(
      await Effect.runPromise(decodeCallerHeaders(encoded))
    ).not.toHaveProperty("analyticsConsent");
  });

  test("rejects a malformed or merged value", async () => {
    for (const invalid of ["yes", "granted, granted", "granted;a b"]) {
      expect(
        await Effect.runPromise(
          Effect.flip(
            decodeCallerHeaders(Headers.set(headers, consentHeader, invalid))
          )
        )
      ).toBeInstanceOf(InvalidCallerHeaders);
    }
  });
});
