import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Logger, Schema } from "effect";
import { RequestHeadersError } from "@/shared/backend/utils/request-headers";
import { makeAuthoritySessionRead } from "./authority-session-read.test-utils";
import {
  CustomerAuthentication,
  type CustomerAuthenticationEnvironment,
  decodeCustomerAccountSession,
} from "./customer-authentication.service";

const customerEmail = testEmailAddress("ada");

type TestUserFields = {
  readonly id?: string;
  readonly name?: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly deletionRequestedAt?: Date | null;
  readonly locale?: string | null;
  readonly createdAt?: Date;
  readonly updatedAt?: Date;
};

const sessionFor = (user: TestUserFields) => ({
  session: {
    id: "session-1",
    token: "token-1",
    expiresAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    userId: user.id ?? "auth-user-1",
    ipAddress: null,
    userAgent: null,
  },
  user: {
    id: "auth-user-1",
    name: "",
    email: customerEmail,
    emailVerified: true,
    image: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...user,
  },
});

const runDecode = (
  session: Parameters<typeof decodeCustomerAccountSession>[0]
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* decodeCustomerAccountSession(session);
    }).pipe(Effect.result)
  );

describe("CustomerAuthentication session adapter", () => {
  test("maps an authoritative Better Auth session to the closed domain shape", async () => {
    const outcome = await runDecode(sessionFor({ deletionRequestedAt: null }));

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      const session = outcome.success;
      assert(session);
      expect(session.accountId).toBe("auth-user-1");
      expect(session.email).toBe(customerEmail);
      expect(session.deletionRequested).toBe(false);
    }
  });

  test("surfaces the deletion marker without exposing Better Auth fields", async () => {
    const outcome = await runDecode(
      sessionFor({ deletionRequestedAt: new Date("2026-09-01T00:00:00Z") })
    );

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      assert(outcome.success);
      expect(outcome.success.deletionRequested).toBe(true);
      expect(Object.keys(outcome.success).sort()).toEqual([
        "accountCreatedAt",
        "accountId",
        "accountUpdatedAt",
        "deletionRequested",
        "displayName",
        "email",
      ]);
    }
  });

  test("carries the saved name and account timestamps as domain values", async () => {
    const outcome = await runDecode(
      sessionFor({
        name: "Ada Lovelace",
        createdAt: new Date("2026-01-05T09:00:00.000Z"),
        updatedAt: new Date("2026-03-07T10:30:00.250Z"),
      })
    );

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      assert(outcome.success);
      expect(outcome.success.displayName).toBe("Ada Lovelace");
      expect(outcome.success.accountCreatedAt).toBeInstanceOf(Temporal.Instant);
      expect(outcome.success.accountCreatedAt.toString()).toBe(
        "2026-01-05T09:00:00Z"
      );
      expect(outcome.success.accountUpdatedAt.toString()).toBe(
        "2026-03-07T10:30:00.25Z"
      );
    }
  });

  test("keeps a non-blank saved name exactly as stored", async () => {
    const outcome = await runDecode(sessionFor({ name: " Ada " }));

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      assert(outcome.success);
      expect(outcome.success.displayName).toBe(" Ada ");
    }
  });

  test("fails closed as unavailable when an account timestamp is not a valid date", async () => {
    const malformed = [
      { createdAt: new Date(Number.NaN) },
      { updatedAt: new Date(Number.NaN) },
    ];
    for (const timestamps of malformed) {
      const outcome = await runDecode(sessionFor(timestamps));

      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        const error = outcome.failure;
        expect(error.reason).toBe("unavailable");
        expect(error.cause?.code).toBe("authentication.session");
      }
    }
  });

  test("leaves the display name null when the saved name is blank", async () => {
    for (const name of ["", "   "]) {
      const outcome = await runDecode(sessionFor({ name }));

      expect(outcome._tag).toBe("Success");
      if (outcome._tag === "Success") {
        assert(outcome.success);
        expect(outcome.success.displayName).toBeNull();
      }
    }
  });

  test("carries a saved en-US or cs-CZ locale preference", async () => {
    for (const locale of ["en-US", "cs-CZ"] as const) {
      const outcome = await runDecode(sessionFor({ locale }));

      expect(outcome._tag).toBe("Success");
      if (outcome._tag === "Success") {
        assert(outcome.success);
        expect(outcome.success.localePreference).toBe(locale);
      }
    }
  });

  test("leaves the locale preference absent for a null or invalid locale", async () => {
    for (const locale of [null, undefined, "fr-FR", "cs", ""]) {
      const outcome = await runDecode(sessionFor({ locale }));

      expect(outcome._tag).toBe("Success");
      if (outcome._tag === "Success") {
        assert(outcome.success);
        expect(outcome.success.localePreference).toBeUndefined();
        expect(Object.keys(outcome.success)).not.toContain("localePreference");
      }
    }
  });

  test("rejects unverified email addresses", async () => {
    const outcome = await runDecode(sessionFor({ emailVerified: false }));

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unverified-email");
    }
  });

  test("rejects malformed identifiers or emails as unauthenticated", async () => {
    const blankId = await runDecode(sessionFor({ id: "   " }));
    expect(blankId._tag).toBe("Failure");
    if (blankId._tag === "Failure") {
      expect(blankId.failure.reason).toBe("unauthenticated");
    }

    const invalidEmail = await runDecode(sessionFor({ email: "not-an-email" }));
    expect(invalidEmail._tag).toBe("Failure");
    if (invalidEmail._tag === "Failure") {
      expect(invalidEmail.failure.reason).toBe("unauthenticated");
    }
  });
});

// Synthetic and strong enough to pass the real configured-secrets gate.
const configuredSecretsRaw =
  "1:test-only-strong-secret-value-9f2c7a41b8e6d530417c";

const runCurrentUser = (environment: CustomerAuthenticationEnvironment) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const authentication = yield* CustomerAuthentication;
      return yield* authentication.currentUser;
    }).pipe(
      Effect.provide(CustomerAuthentication.fromEnvironment(environment)),
      Effect.result
    )
  );

/**
 * The exact annotation shape the fail-closed warning emits — the concrete
 * owner of every key the phase assertions read.
 */
const CapturedFailureWarningAnnotations = Schema.Struct({
  diagnostic: Schema.optionalKey(Schema.String),
  stage: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(Schema.String),
  nextCode: Schema.optionalKey(Schema.String),
});

const capturedWarnings: {
  readonly message: string;
  readonly annotations: typeof CapturedFailureWarningAnnotations.Type;
}[] = [];

const capturingLogger = Logger.make((options) => {
  const [message, annotations] = Array.isArray(options.message)
    ? [
        String(options.message[0]),
        Schema.decodeUnknownSync(CapturedFailureWarningAnnotations)(
          options.message[1] ?? {}
        ),
      ]
    : [String(options.message), {}];
  capturedWarnings.push({ message, annotations });
});

const runCurrentUserCapturingLogs = (
  environment: CustomerAuthenticationEnvironment
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const authentication = yield* CustomerAuthentication;
      return yield* authentication.currentUser;
    }).pipe(
      Effect.provide(CustomerAuthentication.fromEnvironment(environment)),
      Effect.provide(Logger.layer([capturingLogger])),
      Effect.result
    )
  );

/**
 * A minimal stand-in for the auth authority module namespace the phased
 * reader consumes; the module load itself is one of the injected phases.
 */
type AuthorityPhases = Parameters<typeof makeAuthoritySessionRead>[0];
type AuthorityGetSession = Awaited<
  ReturnType<AuthorityPhases["loadAuthority"]>
>["auth"]["api"]["getSession"];

describe("CustomerAuthentication environment classification", () => {
  test("classifies absent Better Auth secrets as not-configured without reading a session", async () => {
    let sessionReads = 0;
    const readCurrentSession = () => {
      sessionReads += 1;
      return Promise.reject(new Error("session authority rejected"));
    };

    const absent = await runCurrentUser({
      readBetterAuthSecretsRaw: () => undefined,
      readCurrentSession,
    });
    expect(absent._tag).toBe("Failure");
    if (absent._tag === "Failure") {
      const error = absent.failure;
      expect(error.reason).toBe("not-configured");
    }

    const blank = await runCurrentUser({
      readBetterAuthSecretsRaw: () => "   ",
      readCurrentSession,
    });
    expect(blank._tag).toBe("Failure");
    if (blank._tag === "Failure") {
      const error = blank.failure;
      expect(error.reason).toBe("not-configured");
    }

    expect(sessionReads).toBe(0);
  });

  test("fails closed as unavailable when configured secrets are invalid", async () => {
    let sessionReads = 0;
    const outcome = await runCurrentUser({
      readBetterAuthSecretsRaw: () => "1:too-weak",
      readCurrentSession: () => {
        sessionReads += 1;
        return Promise.resolve(null);
      },
    });

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.cause?.code).toBe("authentication.session");
    }
    expect(sessionReads).toBe(0);
  });
});

/**
 * The adapter recognizes Better Auth rejections structurally — an error
 * named `APIError` carrying a fixed `status` — so these fixtures build
 * that boundary shape without importing the provider.
 */
const betterAuthApiError = (status: string, message: string): unknown => {
  const cause = new Error(message);
  cause.name = "APIError";
  return Object.assign(cause, { status });
};

/**
 * Mirrors the installed Next.js `throwForMissingRequestStore`
 * construction exactly — including the non-enumerable `__NEXT_ERROR_CODE`
 * — so classification is verified against the real error shape the guard
 * sees in a live deployment. Passing `withErrorCode: false` drops only the
 * code property to pin the message-prefix recognition path.
 */
const nextRequestScopeError = (
  callingExpression: "headers" | "cookies",
  { withErrorCode = true }: { readonly withErrorCode?: boolean } = {}
): Error => {
  const cause = new Error(
    `\`${callingExpression}\` was called outside a request scope. Read more: https://nextjs.org/docs/messages/next-dynamic-api-wrong-context`
  );
  if (!withErrorCode) return cause;
  return Object.defineProperty(cause, "__NEXT_ERROR_CODE", {
    value: "E251",
    enumerable: false,
    configurable: true,
  });
};

describe("CustomerAuthentication session-read failure diagnostics", () => {
  const runRejectedSessionRead = (cause: unknown) =>
    runCurrentUser({
      readBetterAuthSecretsRaw: () => configuredSecretsRaw,
      readCurrentSession: () => Promise.reject(cause),
    });

  test("names a Better Auth rate-limit rejection without exposing its body", async () => {
    const outcome = await runRejectedSessionRead(
      betterAuthApiError(
        "TOO_MANY_REQUESTS",
        "Too many requests. Please try again later."
      )
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.cause?.code).toBe("authentication.session");
      expect(error.diagnostic).toBe("authentication.session.rate-limited");
      expect(JSON.stringify(error)).not.toContain("Too many requests");
    }
  });

  test("names Better Auth API rejections without exposing their body", async () => {
    const outcome = await runRejectedSessionRead(
      betterAuthApiError(
        "INTERNAL_SERVER_ERROR",
        'Host "evil.test" is not in the allowed hosts list.'
      )
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.cause?.code).toBe("authentication.session");
      expect(error.diagnostic).toBe("authentication.session.api-error");
      expect(JSON.stringify(error)).not.toContain("evil.test");
    }
  });

  test("classifies the installed Next.js request-scope error as request-context", async () => {
    const outcome = await runRejectedSessionRead(
      nextRequestScopeError("headers")
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.cause?.code).toBe("authentication.session");
      expect(error.diagnostic).toBe("authentication.session.request-context");
      expect(JSON.stringify(error)).not.toContain("request scope");
    }
  });

  test("recognizes either fixed Next.js identifier alone", async () => {
    const byMessage = await runRejectedSessionRead(
      nextRequestScopeError("cookies", { withErrorCode: false })
    );
    expect(byMessage._tag).toBe("Failure");
    if (byMessage._tag === "Failure") {
      expect(byMessage.failure.diagnostic).toBe(
        "authentication.session.request-context"
      );
    }

    const coded = Object.defineProperty(
      new Error("unrelated trailing text"),
      "__NEXT_ERROR_CODE",
      { value: "E251", enumerable: false, configurable: true }
    );
    const byCode = await runRejectedSessionRead(coded);
    expect(byCode._tag).toBe("Failure");
    if (byCode._tag === "Failure") {
      expect(byCode.failure.diagnostic).toBe(
        "authentication.session.request-context"
      );
    }

    // The bare sentence without the docs URL and without the code is not a
    // shape Next.js produces; it must stay unclassified instead of
    // widening the match.
    const bare = await runRejectedSessionRead(
      new Error("`headers` was called outside a request scope.")
    );
    expect(bare._tag).toBe("Failure");
    if (bare._tag === "Failure") {
      expect(bare.failure.diagnostic).toBe(
        "authentication.session.unclassified"
      );
    }
  });

  test("classifies unknown rejections as unclassified and keeps the fixed session code", async () => {
    const outcome = await runRejectedSessionRead(
      new Error('relation "auth"."user" does not exist')
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.cause?.code).toBe("authentication.session");
      expect(error.diagnostic).toBe("authentication.session.unclassified");
      expect(JSON.stringify(error)).not.toContain("does not exist");
    }
  });
});

/** The failure `currentRequestHeaders` raises when Next's store rejects. */
const requestHeadersFailure = (cause: unknown) =>
  Effect.fail(
    new RequestHeadersError({
      message: "Could not load the current request headers.",
      cause,
    })
  );

describe("CustomerAuthentication authority-read phase diagnostics", () => {
  // The installed `next/headers` rejects with exactly this error outside a
  // request scope (verified against next@16.3.1).
  const withPhases = (
    overrides: Partial<
      Pick<AuthorityPhases, "requestHeaders" | "loadAuthority">
    >
  ) => {
    capturedWarnings.length = 0;
    return runCurrentUserCapturingLogs({
      readBetterAuthSecretsRaw: () => configuredSecretsRaw,
      readCurrentSession: makeAuthoritySessionRead({
        requestHeaders: Effect.succeed(new Headers({ host: "workspace.test" })),
        loadAuthority: async () => ({
          auth: {
            api: {
              getSession: async () => null,
            },
          },
        }),
        ...overrides,
      }),
    });
  };

  const lastWarning = () => {
    const warning = capturedWarnings.at(-1);
    assert(warning, "Expected a session read warning");
    return warning;
  };

  test("reads the phases in the original order: auth-import, request-headers, get-session", async () => {
    capturedWarnings.length = 0;
    const order: string[] = [];
    let sessionHeaders: Headers | undefined;
    const outcome = await runCurrentUserCapturingLogs({
      readBetterAuthSecretsRaw: () => configuredSecretsRaw,
      readCurrentSession: makeAuthoritySessionRead({
        loadAuthority: async () => {
          order.push("auth-import");
          return {
            auth: {
              api: {
                getSession: async (input) => {
                  order.push("get-session");
                  sessionHeaders = input.headers;
                  return null;
                },
              },
            },
          };
        },
        requestHeaders: Effect.sync(() => {
          order.push("request-headers");
          return new Headers({ host: "workspace.test" });
        }),
      }),
    });

    expect(outcome._tag).toBe("Success");
    expect(order).toEqual(["auth-import", "request-headers", "get-session"]);
    expect(sessionHeaders?.get("host")).toBe("workspace.test");
    expect(capturedWarnings).toHaveLength(0);
  });

  test("attributes a frozen foreign rejection without mutating it", async () => {
    const frozen = Object.freeze(nextRequestScopeError("headers"));
    const outcome = await withPhases({
      requestHeaders: requestHeadersFailure(frozen),
    });

    expect(Object.isFrozen(frozen)).toBe(true);
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.diagnostic).toBe("authentication.session.request-context");
    }
    const warning = lastWarning();
    expect(warning.annotations.stage).toBe("request-headers");
    expect(warning.annotations.nextCode).toBe("E251");
    expect("__NEXT_ERROR_CODE" in frozen && frozen.__NEXT_ERROR_CODE).toBe(
      "E251"
    );
  });

  test("attributes a rejected primitive as unknown category without carrying it", async () => {
    const outcome = await withPhases({
      requestHeaders: requestHeadersFailure("auth resolver offline"),
    });

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.diagnostic).toBe("authentication.session.unclassified");
    }
    const warning = lastWarning();
    expect(warning.annotations.stage).toBe("request-headers");
    expect(warning.annotations.category).toBe("Unknown");
    expect(warning.annotations.nextCode).toBeUndefined();
    expect(JSON.stringify(warning)).not.toContain("auth resolver offline");
  });

  test("classifies the Next.js after-phase code as request-context with its code", async () => {
    const afterPhaseError = Object.defineProperty(
      new Error(
        "Route /en-US/checkout/pay used `headers()` inside `after()` while rendering. This is not supported. See more info here: https://nextjs.org/docs/app/api-reference/functions/after"
      ),
      "__NEXT_ERROR_CODE",
      { value: "E1378", enumerable: false, configurable: true }
    );

    const direct = await runCurrentUser({
      readBetterAuthSecretsRaw: () => configuredSecretsRaw,
      readCurrentSession: () => Promise.reject(afterPhaseError),
    });
    expect(direct._tag).toBe("Failure");
    if (direct._tag === "Failure") {
      const error = direct.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.cause?.code).toBe("authentication.session");
      expect(error.diagnostic).toBe("authentication.session.request-context");
      expect(JSON.stringify(error)).not.toContain("after()");
    }

    const outcome = await withPhases({
      requestHeaders: requestHeadersFailure(afterPhaseError),
    });
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.diagnostic).toBe("authentication.session.request-context");
    }
    const warning = lastWarning();
    expect(warning.annotations.stage).toBe("request-headers");
    expect(warning.annotations.nextCode).toBe("E1378");
    expect(JSON.stringify(warning)).not.toContain("after()");
  });

  test("tags an auth-import TypeError without carrying the raw failure", async () => {
    const outcome = await withPhases({
      loadAuthority: () =>
        Promise.reject(
          new TypeError("Cannot read properties of undefined (reading 'auth')")
        ),
    });

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.reason).toBe("unavailable");
      expect(error.diagnostic).toBe("authentication.session.unclassified");
    }
    const warning = lastWarning();
    expect(warning.annotations.stage).toBe("auth-import");
    expect(warning.annotations.category).toBe("TypeError");
    expect(warning.annotations.nextCode).toBeUndefined();
    expect(JSON.stringify(warning)).not.toContain("Cannot read properties");
  });

  test("tags a get-session rate-limit rejection as rate-limited", async () => {
    const rejectingGetSession: AuthorityGetSession = () =>
      Promise.reject(
        betterAuthApiError(
          "TOO_MANY_REQUESTS",
          "Too many requests. Please try again later."
        )
      );
    const outcome = await withPhases({
      loadAuthority: async () => ({
        auth: {
          api: {
            getSession: rejectingGetSession,
          },
        },
      }),
    });

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      const error = outcome.failure;
      expect(error.diagnostic).toBe("authentication.session.rate-limited");
    }
    const warning = lastWarning();
    expect(warning.annotations.stage).toBe("get-session");
    // Better Auth API rejections already carry a specific diagnostic, so the
    // constructor-category stays outside its allowlist on purpose.
    expect(warning.annotations.category).toBe("Unknown");
    expect(warning.annotations.diagnostic).toBe(
      "authentication.session.rate-limited"
    );
  });
});
