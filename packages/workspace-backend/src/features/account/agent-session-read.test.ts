import { describe, expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AccountPageRpcs,
  Caller,
  layerCallerContextClient,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { APIError } from "better-auth";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Cause,
  Effect,
  Layer,
  Logger,
  Option,
  References,
  Schema,
} from "effect";
import { RpcSerialization, RpcTest } from "effect/rpc";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AccountPageRpcHandlers } from "./account-page-rpc-handlers";
import { readAgentSession } from "./agent-session-read";
import { ContainerAccountReaders } from "./auth/container-auth";
import { WorkspaceSessionAuthority } from "./auth/rpc-session";

forbidCheckoutNetwork();

const createdAt = new Date("2026-01-01T00:00:00Z");

const sessionCookie = (login: string) =>
  `__Secure-better-auth.session_token=${login}`;

const loginOf = (headers: Headers) =>
  headers.get("cookie")?.split("session_token=")[1]?.split(";")[0] ?? "";

const userOf = (login: string) => ({
  id: `account-${login}`,
  email: testEmailAddress(`agent-session-${login}`),
  emailVerified: true,
  name: `Synthetic ${login}`,
  createdAt,
  updatedAt: createdAt,
});

const caller = (
  overrides: Partial<typeof Caller.Service> = {}
): typeof Caller.Service => ({
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
  ...overrides,
});

const signedIn = (login: string) => caller({ cookie: sessionCookie(login) });

type HostOptions = {
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly deletionRequested?: boolean;
  readonly deletionRequestedByLogin?: Readonly<Record<string, boolean>>;
  readonly review?: boolean;
  readonly reviewFails?: boolean;
  readonly stale?: boolean;
  readonly sessionFailure?: unknown;
  readonly omitAuthority?: boolean;
  readonly dotypos?: false;
  readonly role?: "ordinary" | "api" | "tasks-worker";
  readonly runtimePr?: number;
};

const installedHost = async (prNumber: number, options: HostOptions = {}) => {
  const database = await makeRecordingWorkspaceDatabase(() => []);
  const lock = makeRecordingAdvisoryLock();
  const role = options.role === "tasks-worker" ? "tasks-worker" : "api";
  const runtime = runtimeFor(prNumber, role);
  const { calendar, calendarResources } = makePreviewHarness(`pr-${prNumber}`);
  const dotyposRequests: string[] = [];
  const { service } = makeInMemoryDotypos(
    {},
    {
      onRequest: ({ operation }) =>
        Effect.sync(() => {
          dotyposRequests.push(operation);
        }),
    }
  );
  let sessionReads = 0;
  const logged: unknown[] = [];
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    if (logLevel === "Warn" || logLevel === "Error") {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      logged.push({ logLevel, message, annotations });
    }
  });

  const authorityLayer = options.omitAuthority
    ? Layer.empty
    : Layer.succeed(WorkspaceSessionAuthority, {
        getSession: async ({ headers }) => {
          sessionReads += 1;
          if (options.sessionFailure !== undefined) {
            throw options.sessionFailure;
          }
          if (options.stale) return null;
          const login = loginOf(headers);
          if (!login) return null;
          const deletionRequested =
            options.deletionRequestedByLogin?.[login] ??
            options.deletionRequested ??
            false;
          return {
            user: {
              ...userOf(login),
              ...(options.email !== undefined && { email: options.email }),
              emailVerified: options.emailVerified ?? true,
              deletionRequestedAt: deletionRequested ? createdAt : null,
            },
          };
        },
      });

  const layer = Layer.mergeAll(
    database.layer,
    lock.layer,
    authorityLayer,
    Layer.mock(ReviewAccounts)({
      isReviewAccount: () =>
        options.reviewFails
          ? Effect.fail(
              new EffectDrizzleQueryError({
                query: "select 1",
                params: [],
                cause: Cause.fail(new Error("Synthetic review lookup failure")),
              })
            )
          : Effect.succeed(options.review ?? false),
    }),
    Layer.succeed(ContainerAccountReaders, null),
    Logger.layer([logger]),
    options.role === "ordinary"
      ? Layer.empty
      : previewExternalProviders({
          binding: bindingFor(runtime),
          role,
          calendar,
          calendarResources,
          ...(options.dotypos !== false && {
            dotypos: Layer.succeed(DotyposService, service),
          }),
        }),
    configured({
      ...runtimeSettingsFor(runtimeFor(options.runtimePr ?? prNumber, role)),
    })
  );

  return {
    database,
    dotyposRequests,
    layer,
    logged,
    sessionReads: () => sessionReads,
  };
};

const agentSessionCodec = () => {
  const rpc = AccountPageRpcs.requests.get("Account.agentSession");
  if (!rpc) throw new Error("Missing Account.agentSession RPC");
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  return codecFor(rpc.successSchema);
};

const requestAgentSession = (
  host: Awaited<ReturnType<typeof installedHost>>,
  who: typeof Caller.Service
) =>
  Effect.runPromise(
    RpcTest.makeClient(AccountPageRpcs).pipe(
      Effect.flatMap((client) => client["Account.agentSession"]()),
      Effect.map((reply) => {
        const codec = agentSessionCodec();
        const encoded = Schema.encodeSync(codec)(reply);
        return {
          decoded: Schema.decodeUnknownSync(codec)(encoded),
          wireBytes: Schema.decodeUnknownSync(Schema.Uint8Array)(encoded),
        };
      }),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountPageRpcHandlers,
          CallerContextLive,
          layerCallerContextClient(who)
        ).pipe(Layer.provide(host.layer))
      )
    )
  );

describe("Account.agentSession", () => {
  test("answers signed-in for a verified account without DB or Dotypos queries or identity bytes", async () => {
    const host = await installedHost(1961);
    const result = await requestAgentSession(host, signedIn("ada"));

    expect(result).toMatchObject({
      _tag: "Success",
      success: { decoded: "signed-in" },
    });
    expect(host.sessionReads()).toBe(1);
    expect(host.database.statements).toEqual([]);
    expect(host.dotyposRequests).toEqual([]);
    expect(host.logged).toHaveLength(0);
    if (result._tag === "Success") {
      const wireText = Buffer.from(result.success.wireBytes).toString("utf8");
      expect(wireText).not.toContain(userOf("ada").email);
      expect(wireText).not.toContain(userOf("ada").id);
      expect(wireText).not.toContain(userOf("ada").name);
    }
  });

  test("answers signed-in for a review account session", async () => {
    const host = await installedHost(1962, { review: true });
    expect(await requestAgentSession(host, signedIn("reviewer"))).toMatchObject(
      {
        _tag: "Success",
        success: { decoded: "signed-in" },
      }
    );
    expect(host.sessionReads()).toBe(1);
    expect(host.dotyposRequests).toEqual([]);
  });

  test("answers deletion-pending distinctly from signed-in", async () => {
    const host = await installedHost(1963, { deletionRequested: true });
    expect(await requestAgentSession(host, signedIn("ada"))).toMatchObject({
      _tag: "Success",
      success: { decoded: "deletion-pending" },
    });
    expect(host.sessionReads()).toBe(1);
    expect(host.database.statements).toEqual([]);
    expect(host.dotyposRequests).toEqual([]);
    expect(host.logged).toHaveLength(0);
  });

  test.each([
    { name: "a guest without cookies", who: caller(), expectedReads: 0 },
    {
      name: "a non-session cookie",
      who: caller({ cookie: "__Host-workspace-marketing-pending=1" }),
      expectedReads: 0,
    },
    {
      name: "an unverified email",
      who: signedIn("ada"),
      options: { emailVerified: false },
      expectedReads: 1,
    },
    {
      name: "a stale session",
      who: signedIn("ada"),
      options: { stale: true },
      expectedReads: 1,
    },
    {
      name: "a malformed session email",
      who: signedIn("ada"),
      options: { email: "not-an-email" },
      expectedReads: 1,
    },
  ])(
    "answers signed-out for $name without operational error logs",
    async ({ who, options, expectedReads }) => {
      const host = await installedHost(1964, options);
      expect(await requestAgentSession(host, who)).toMatchObject({
        _tag: "Success",
        success: { decoded: "signed-out" },
      });
      expect(host.sessionReads()).toBe(expectedReads);
      expect(host.logged).toHaveLength(0);
    }
  );

  test.each([
    {
      name: "a throwing session read",
      options: { sessionFailure: new Error("Synthetic session outage") },
    },
    {
      name: "a denied Better Auth APIError",
      options: {
        sessionFailure: new APIError("FORBIDDEN", { code: "DENIED" }),
      },
    },
    {
      name: "a failing review account lookup",
      options: { reviewFails: true },
    },
    {
      name: "a missing session authority",
      options: { omitAuthority: true },
    },
  ])(
    "fails with AccountAccessRefused(unavailable) on $name",
    async ({ options }) => {
      const host = await installedHost(1965, options);
      expect(await requestAgentSession(host, signedIn("ada"))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AccountAccessRefused", reason: "unavailable" },
      });
      expect(host.logged.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(host.logged).includes(sessionCookie("ada"))).toBe(
        false
      );
      expect(JSON.stringify(host.logged).includes(userOf("ada").email)).toBe(
        false
      );
    }
  );

  test("fails readAgentSession directly when Caller carries no resolved session", async () => {
    const result = await Effect.runPromise(
      Effect.result(readAgentSession).pipe(
        Effect.provideService(Caller, caller())
      )
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerAuthenticationUnavailable" },
    });
  });

  test.each([
    ["ordinary host", { role: "ordinary" }],
    ["worker", { role: "tasks-worker" }],
    ["wrong PR settings", { runtimePr: 1969 }],
    ["missing customer provider", { dotypos: false }],
  ] as const)(
    "refuses %s in RequireAccountPageHost before reading the session",
    async (_, options) => {
      const host = await installedHost(1966, {
        ...options,
        sessionFailure: new Error("Unexpected session read on unverified host"),
      });
      expect(await requestAgentSession(host, signedIn("ada"))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AccountAccessRefused", reason: "unavailable" },
      });
      expect(host.sessionReads()).toBe(0);
      expect(host.database.statements).toEqual([]);
      expect(host.dotyposRequests).toEqual([]);
    }
  );

  test("isolates concurrent callers and forgets the preceding session across requests", async () => {
    const host = await installedHost(1967, {
      deletionRequestedByLogin: { ada: false, grace: true },
    });

    const [ada, grace, guest] = await Promise.all([
      requestAgentSession(host, signedIn("ada")),
      requestAgentSession(host, signedIn("grace")),
      requestAgentSession(host, caller()),
    ]);
    expect(ada).toMatchObject({
      _tag: "Success",
      success: { decoded: "signed-in" },
    });
    expect(grace).toMatchObject({
      _tag: "Success",
      success: { decoded: "deletion-pending" },
    });
    expect(guest).toMatchObject({
      _tag: "Success",
      success: { decoded: "signed-out" },
    });

    expect(await requestAgentSession(host, caller())).toMatchObject({
      _tag: "Success",
      success: { decoded: "signed-out" },
    });
  });
});
