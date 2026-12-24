import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAgentClientIdSchema } from "@deskohub/workspace-domain/features/account/customer-agent-client";
import type { User } from "better-auth";
import { DrizzleQueryError } from "drizzle-orm";
import { Effect, Option } from "effect";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { censorLogValue } from "@/shared/backend/logging/censorship";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { withInstantSleeps } from "@/shared/testing/workspace-test-clock.test-utils";
import { customerAccountIdSchema } from "../../customer-account";
import { CustomerAuthentication } from "../customer-authentication.service";
import {
  type CustomerAgentAuthority,
  CustomerAgentAuthorization,
  customerAuthenticationForAgent,
  isProviderRejection,
  readAgentAccessToken,
} from "./customer-agent-authorization.service";

const RESOURCE = "https://workspace.test/api/mcp";
const CLIENT_ID = customerAgentClientIdSchema.make(
  "https://client.example/agent.json"
);
const ACCOUNT_ID = customerAccountIdSchema.make("account-1");
const TOKEN = "agent-access-token";
const customerEmail = testEmailAddress("agent-customer");

/** The Workspace columns on the identity row beyond Better Auth's own. */
type UserRow = User & {
  readonly deletionRequestedAt?: Date | null;
  readonly locale?: string | null;
};

const userRow = (fields: Partial<UserRow> = {}): UserRow => ({
  id: ACCOUNT_ID,
  name: "",
  email: customerEmail,
  emailVerified: true,
  image: null,
  createdAt: new Date("2026-10-01T00:00:00Z"),
  updatedAt: new Date("2026-10-01T00:00:00Z"),
  ...fields,
});

/** Introspection claims as the provider reports them. */
type AccessTokenClaims = {
  readonly active?: boolean;
  readonly sub?: string | undefined;
  readonly client_id?: string | undefined;
  readonly scope?: string | undefined;
  readonly aud?: string | ReadonlyArray<string> | undefined;
};

const activeClaims = (claims: AccessTokenClaims = {}) => ({
  active: true,
  sub: ACCOUNT_ID,
  client_id: CLIENT_ID,
  scope: "reservations:read reservations:create",
  aud: RESOURCE,
  ...claims,
});

/** An error shaped like Better Auth's rejection of a token it doesn't know. */
const providerRejection = () =>
  Object.assign(new Error("invalid access token"), { name: "APIError" });

/** An error shaped like Better Auth's API error with an HTTP status. */
const providerError = (statusCode: number) =>
  Object.assign(new Error("provider error"), { name: "APIError", statusCode });

const authorityWith = (
  overrides: Partial<CustomerAgentAuthority> = {}
): CustomerAgentAuthority => ({
  resource: RESOURCE,
  validateAccessToken: async () => activeClaims(),
  findUser: async () => userRow(),
  ...overrides,
});

const authorize = (authority: CustomerAgentAuthority, token = TOKEN) =>
  Effect.runPromise(
    Effect.flatMap(CustomerAgentAuthorization, (authorization) =>
      authorization.authorize(token)
    ).pipe(
      Effect.provide(CustomerAgentAuthorization.fromAuthority(authority)),
      Effect.result
    )
  );

const currentUser = (authority: CustomerAgentAuthority) =>
  Effect.runPromise(
    Effect.flatMap(CustomerAgentAuthorization, (authorization) =>
      authorization.currentUser(TOKEN)
    ).pipe(
      Effect.provide(CustomerAgentAuthorization.fromAuthority(authority)),
      Effect.result
    )
  );

const failureReason = async (authority: CustomerAgentAuthority) => {
  const outcome = await authorize(authority);
  return outcome._tag === "Failure" ? outcome.failure.reason : "granted";
};

describe("CustomerAgentAuthorization.authorize", () => {
  test("grants the token's account, client, and known scopes", async () => {
    const validated: string[] = [];
    const looked: string[] = [];
    const outcome = await authorize(
      authorityWith({
        validateAccessToken: async (token) => {
          validated.push(token);
          return activeClaims({
            scope:
              "offerings:read reservations:read reservations:create offline_access openid unknown:scope",
          });
        },
        findUser: async (accountId) => {
          looked.push(accountId);
          return userRow();
        },
      })
    );

    expect(outcome._tag).toBe("Success");
    if (outcome._tag !== "Success") return;
    expect(outcome.success.accountId).toBe(ACCOUNT_ID);
    expect(outcome.success.clientId).toBe(CLIENT_ID);
    expect([...outcome.success.scopes].sort()).toEqual([
      "offerings:read",
      "reservations:create",
      "reservations:read",
    ]);
    expect(validated).toEqual([TOKEN]);
    expect(looked).toEqual([ACCOUNT_ID]);
  });

  test.each([
    ["keeps administration on a token that carries it", true],
    ["grants no administration to a token without it", false],
  ])("%s", async (_, administration) => {
    const outcome = await authorize(
      authorityWith({
        validateAccessToken: async () =>
          activeClaims({
            scope: administration
              ? "reservations:read administration offline_access"
              : "reservations:read offline_access",
          }),
      })
    );

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.success.scopes.has("administration")).toBe(administration);
      expect(outcome.success.scopes.has("reservations:read")).toBe(true);
    }
  });

  test("grants no scopes when the token names none", async () => {
    const outcome = await authorize(
      authorityWith({
        validateAccessToken: async () => activeClaims({ scope: undefined }),
      })
    );

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") expect(outcome.success.scopes.size).toBe(0);
  });

  test("accepts an audience list that includes this resource", async () => {
    const outcome = await authorize(
      authorityWith({
        validateAccessToken: async () =>
          activeClaims({ aud: ["https://elsewhere.example/api", RESOURCE] }),
      })
    );

    expect(outcome._tag).toBe("Success");
  });

  test.each([
    ["a token the provider rejects", { reject: providerRejection }],
    [
      "a token the provider refuses as unauthorized",
      { reject: () => providerError(401) },
    ],
    ["an inactive token", { claims: { active: false } }],
    [
      "a token for another resource",
      { claims: { aud: "https://elsewhere.example/api/mcp" } },
    ],
    ["a token without an audience", { claims: { aud: undefined } }],
    ["a token without a subject", { claims: { sub: undefined } }],
    ["a token with an empty subject", { claims: { sub: "" } }],
    ["a token without a client", { claims: { client_id: undefined } }],
    ["a token with an empty client", { claims: { client_id: "" } }],
  ] as const)("refuses %s as an invalid token", async (_name, setup) => {
    let looked = false;
    const reason = await failureReason(
      authorityWith({
        validateAccessToken: async () => {
          if ("reject" in setup) throw setup.reject();
          return activeClaims(setup.claims);
        },
        findUser: async () => {
          looked = true;
          return userRow();
        },
      })
    );

    expect(reason).toBe("invalid-token");
    expect(looked).toBe(false);
  });

  test.each([
    ["a deleted account", null],
    ["an unverified account", userRow({ emailVerified: false })],
    [
      "an account pending deletion",
      userRow({ deletionRequestedAt: new Date("2026-10-02T00:00:00Z") }),
    ],
    ["an account without a valid email", userRow({ email: "not-an-email" })],
    ["a row for another account", userRow({ id: "account-2" })],
  ] as const)("refuses %s as unavailable to the agent", async (_name, user) => {
    expect(
      await failureReason(authorityWith({ findUser: async () => user }))
    ).toBe("account-unavailable");
  });

  test.each([
    [
      "the token check fails",
      authorityWith({
        validateAccessToken: async () => {
          throw new Error("connection reset");
        },
      }),
      "authentication.agent-token.verification",
    ],
    [
      "the provider fails the token check",
      authorityWith({
        validateAccessToken: async () => {
          throw providerError(500);
        },
      }),
      "authentication.agent-token.verification",
    ],
    [
      "the provider limits the token check",
      authorityWith({
        validateAccessToken: async () => {
          throw providerError(429);
        },
      }),
      "authentication.agent-token.verification",
    ],
    [
      "the token check answers with no claims",
      authorityWith({ validateAccessToken: async () => null }),
      "authentication.agent-token.claims-decode",
    ],
    [
      "the account read fails",
      authorityWith({
        findUser: async () => {
          throw new Error("connection reset");
        },
      }),
      "authentication.agent-token.account-lookup",
    ],
    [
      "the account read fails with a provider error",
      authorityWith({
        findUser: async () => {
          throw providerRejection();
        },
      }),
      "authentication.agent-token.account-lookup",
    ],
    [
      "the account session contains an invalid timestamp",
      authorityWith({
        findUser: async () => userRow({ createdAt: new Date(Number.NaN) }),
      }),
      "authentication.agent-token.account-session-decode",
    ],
  ] as const)(
    "reports and logs an unavailable authorization when %s",
    async (_name, authority, failureCode) => {
      const outcome = await authorize(authority);
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag !== "Failure") return;

      expect(censorLogValue({ cause: outcome.failure })).toMatchObject({
        cause: {
          _tag: "CustomerAgentAuthorizationError",
          reason: "unavailable",
          failureCode,
        },
      });
    }
  );

  test("re-reads the account on every call", async () => {
    let deletionRequestedAt: Date | null = null;
    const authority = authorityWith({
      findUser: async () => userRow({ deletionRequestedAt }),
    });

    expect((await authorize(authority))._tag).toBe("Success");
    deletionRequestedAt = new Date("2026-10-02T00:00:00Z");
    expect(await failureReason(authority)).toBe("account-unavailable");
  });
});

describe("isProviderRejection", () => {
  test.each([
    ["an API error without a status", providerRejection(), true],
    ["a 400 API error", providerError(400), true],
    ["a 401 API error", providerError(401), true],
    ["a 404 API error", providerError(404), true],
    ["a 408 API error", providerError(408), false],
    ["a 429 API error", providerError(429), false],
    ["a 500 API error", providerError(500), false],
    ["a 503 API error", providerError(503), false],
    ["another error", new Error("connection reset"), false],
    ["a non-error", { name: "APIError" }, false],
  ] as const)("classifies %s", (_name, cause, rejected) => {
    expect(isProviderRejection(cause)).toBe(rejected);
  });
});

describe("CustomerAgentAuthorization.currentUser", () => {
  test("gives the customer session the token acts for", async () => {
    const outcome = await currentUser(
      authorityWith({ findUser: async () => userRow({ locale: "cs-CZ" }) })
    );

    expect(outcome._tag).toBe("Success");
    if (outcome._tag !== "Success") return;
    const { accountCreatedAt, accountUpdatedAt, ...session } = requireValue(
      outcome.success,
      "customer session"
    );
    expect(session).toEqual({
      accountId: ACCOUNT_ID,
      email: reservationCustomerEmailSchema.make(customerEmail),
      deletionRequested: false,
      displayName: null,
      localePreference: "cs-CZ",
    });
    expect(accountCreatedAt.toString()).toBe("2026-10-01T00:00:00Z");
    expect(accountUpdatedAt.toString()).toBe("2026-10-01T00:00:00Z");
  });

  test.each([
    [
      "an invalid token",
      authorityWith({
        validateAccessToken: async () => {
          throw providerRejection();
        },
      }),
    ],
    [
      "an account unavailable to the agent",
      authorityWith({ findUser: async () => null }),
    ],
  ] as const)("reads %s as signed out", async (_name, authority) => {
    const outcome = await currentUser(authority);

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag !== "Failure") return;
    expect(outcome.failure._tag).toBe("CustomerAccountAccessError");
    expect(outcome.failure.reason).toBe("unauthenticated");
  });

  test("reports an unavailable check as unavailable", async () => {
    const outcome = await currentUser(
      authorityWith({
        validateAccessToken: async () => {
          throw new Error("connection reset");
        },
      })
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag !== "Failure") return;
    expect(outcome.failure.reason).toBe("unavailable");
    expect(outcome.failure.cause?.code).toBe("authentication.agent-token");
  });
});

describe("customerAuthenticationForAgent", () => {
  const readCurrentUser = (authority: CustomerAgentAuthority, token: string) =>
    Effect.runPromise(
      Effect.flatMap(
        CustomerAuthentication,
        (authentication) => authentication.currentUser
      ).pipe(
        Effect.provide(customerAuthenticationForAgent(token)),
        Effect.provide(CustomerAgentAuthorization.fromAuthority(authority)),
        Effect.result
      )
    );

  test("authenticates requests as the customer the token acts for", async () => {
    const validated: string[] = [];
    const outcome = await readCurrentUser(
      authorityWith({
        validateAccessToken: async (token) => {
          validated.push(token);
          return activeClaims();
        },
      }),
      TOKEN
    );

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.success?.accountId).toBe(ACCOUNT_ID);
    }
    expect(validated).toEqual([TOKEN]);
  });

  test("re-verifies the token on every read", async () => {
    let reads = 0;
    const authority = authorityWith({
      validateAccessToken: async () => {
        reads += 1;
        return activeClaims();
      },
    });

    await Effect.runPromise(
      Effect.flatMap(CustomerAuthentication, (authentication) =>
        Effect.zip(authentication.currentUser, authentication.currentUser)
      ).pipe(
        Effect.provide(customerAuthenticationForAgent(TOKEN)),
        Effect.provide(CustomerAgentAuthorization.fromAuthority(authority))
      )
    );

    expect(reads).toBe(2);
  });

  test("fails a revoked token as unauthenticated", async () => {
    const outcome = await readCurrentUser(
      authorityWith({
        validateAccessToken: async () => activeClaims({ active: false }),
      }),
      TOKEN
    );

    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect(outcome.failure.reason).toBe("unauthenticated");
    }
  });
});

describe("readAgentAccessToken", () => {
  const read = (authorization?: string) =>
    readAgentAccessToken(
      new Headers(authorization === undefined ? {} : { authorization })
    );

  test.each([
    ["Bearer abc.def-ghi_jkl", "abc.def-ghi_jkl"],
    ["bearer abc", "abc"],
    ["BEARER abc", "abc"],
    ["  Bearer abc  ", "abc"],
  ])("reads the token from %p", (header, token) => {
    expect(read(header)).toEqual(Option.some(token));
  });

  test.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["another scheme", "Basic YWJjOmRlZg=="],
    ["a scheme without a token", "Bearer"],
    ["a token with spaces", "Bearer abc def"],
    ["a scheme without a separator", "Bearerabc"],
  ])("reads nothing from %s", (_name, header) => {
    expect(read(header)).toEqual(Option.none());
  });
});

/** A node-postgres read that timed out, as Drizzle reports it. */
const databaseTimeout = () =>
  new DrizzleQueryError(
    'select "id" from "auth"."oauth_resource" where "identifier" = $1',
    [RESOURCE],
    new Error("Query read timeout")
  );

/** A node-postgres read the database refused for good. */
const missingTable = () =>
  new DrizzleQueryError(
    'select "id" from "auth"."user" where "id" = $1',
    [ACCOUNT_ID],
    Object.assign(new Error('relation "auth.user" does not exist'), {
      code: "42P01",
    })
  );

/** Rejects with each failure in turn, then answers with the value. */
const failingThen = <A>(failures: ReadonlyArray<unknown>, value: A) => {
  let attempts = 0;
  const read = async () => {
    const failure = failures[attempts];
    attempts += 1;
    if (attempts <= failures.length) throw failure;
    return value;
  };
  return { read, attempts: () => attempts };
};

const authorizeRetrying = (authority: CustomerAgentAuthority) =>
  Effect.flatMap(CustomerAgentAuthorization, (authorization) =>
    authorization.authorize(TOKEN)
  ).pipe(
    Effect.provide(CustomerAgentAuthorization.fromAuthority(authority)),
    Effect.result,
    withInstantSleeps,
    Effect.runPromise
  );

describe("CustomerAgentAuthorization database retries", () => {
  test("retries a token check that timed out in the database", async () => {
    const check = failingThen([databaseTimeout(), databaseTimeout()], {
      ...activeClaims(),
    });

    const outcome = await authorizeRetrying(
      authorityWith({ validateAccessToken: check.read })
    );

    expect(outcome._tag).toBe("Success");
    expect(check.attempts()).toBe(3);
  });

  test("retries an account read that timed out in the database", async () => {
    const lookup = failingThen([databaseTimeout()], userRow());

    const outcome = await authorizeRetrying(
      authorityWith({ findUser: lookup.read })
    );

    expect(outcome._tag).toBe("Success");
    expect(lookup.attempts()).toBe(2);
  });

  test.each([
    [
      "token check",
      "validateAccessToken",
      "authentication.agent-token.verification",
    ],
    ["account read", "findUser", "authentication.agent-token.account-lookup"],
  ] as const)(
    "reports the %s unavailable once its retries are exhausted",
    async (_name, read, failureCode) => {
      const timeouts = failingThen(
        Array.from({ length: 10 }, databaseTimeout),
        null
      );

      const outcome = await authorizeRetrying(
        authorityWith({ [read]: timeouts.read })
      );

      expect(outcome._tag === "Failure" && outcome.failure).toMatchObject({
        reason: "unavailable",
        failureCode,
      });
      expect(timeouts.attempts()).toBe(3);
    }
  );

  test.each([
    ["a temporary limit", 429, "unavailable"],
    ["a refusal", 401, "invalid-token"],
  ] as const)(
    "reports %s after a database timeout as it is",
    async (_name, status, reason) => {
      const check = failingThen(
        [databaseTimeout(), providerError(status)],
        activeClaims()
      );

      const outcome = await authorizeRetrying(
        authorityWith({ validateAccessToken: check.read })
      );

      expect(outcome._tag === "Failure" && outcome.failure.reason).toBe(reason);
      expect(check.attempts()).toBe(2);
    }
  );

  test("never retries a token the provider refuses", async () => {
    const check = failingThen([providerRejection()], activeClaims());

    const outcome = await authorizeRetrying(
      authorityWith({ validateAccessToken: check.read })
    );

    expect(outcome._tag === "Failure" && outcome.failure.reason).toBe(
      "invalid-token"
    );
    expect(check.attempts()).toBe(1);
  });

  test.each([
    [
      "token check",
      "validateAccessToken",
      "authentication.agent-token.verification",
    ],
    ["account read", "findUser", "authentication.agent-token.account-lookup"],
  ] as const)(
    "never retries a permanent database error in the %s",
    async (_name, read, failureCode) => {
      const refusal = failingThen([missingTable()], null);

      const outcome = await authorizeRetrying(
        authorityWith({ [read]: refusal.read })
      );

      expect(outcome._tag === "Failure" && outcome.failure).toMatchObject({
        reason: "unavailable",
        failureCode,
      });
      expect(refusal.attempts()).toBe(1);
    }
  );
});

describe("CustomerAgentAuthorization.fromAuthorityLoader", () => {
  test("loads the authority only when the service is used", async () => {
    let loads = 0;
    const layer = CustomerAgentAuthorization.fromAuthorityLoader(
      Effect.sync(() => {
        loads += 1;
        return authorityWith();
      })
    );

    const authorization = await Effect.runPromise(
      Effect.provide(CustomerAgentAuthorization, layer)
    );
    expect(loads).toBe(0);

    const outcome = await Effect.runPromise(
      authorization.authorize(TOKEN).pipe(Effect.result)
    );
    expect(outcome._tag).toBe("Success");
    expect(loads).toBe(1);

    const challenge = await Effect.runPromise(
      authorization.challenge({ kind: "invalid-token" })
    );
    expect(challenge.status).toBe(401);
    expect(loads).toBe(2);
  });
});
