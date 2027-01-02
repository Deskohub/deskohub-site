import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  type EntryPackGiftSignIn,
  layerCallerContextClient,
  PassesRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { refusedHosts } from "../../shared/preview-host-markers.test-utils";
import { configured } from "../../shared/preview-runtime.test-utils";
import { SealedStateTokenError } from "../../shared/sealed-state-error";
import { workspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { makePassesRpcHandlers } from "./passes-rpc-handlers";

const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const holderAccountId = customerAccountIdSchema.make("synthetic-holder");
const email = testEmailAddress("passes-gift-rpc");

// A pool that never connects: the stubbed resolver issues no query.
const untouchedDatabase = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://127.0.0.1:1/synthetic",
      maxConnections: 1,
      applicationName: "passes-rpc-handlers-test",
    })
  )
);

const reviewAccounts = ReviewAccounts.Default.pipe(
  Layer.provide(untouchedDatabase)
);

type HandlerOverrides = NonNullable<
  Parameters<typeof makePassesRpcHandlers>[0]
>;

const passesClient = RpcTest.makeClient(PassesRpcs, { flatten: true });

const callPasses = <A, E>(
  overrides: HandlerOverrides,
  call: (client: Effect.Success<typeof passesClient>) => Effect.Effect<A, E>,
  {
    cookie,
    host = reviewAccounts,
    database = untouchedDatabase,
  }: {
    readonly cookie?: string;
    readonly host?: Layer.Layer<ReviewAccounts>;
    readonly database?: typeof untouchedDatabase;
  } = {}
) =>
  Effect.runPromise(
    passesClient.pipe(
      Effect.flatMap(call),
      Effect.exit,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          makePassesRpcHandlers(overrides),
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            ...(cookie !== undefined && { cookie }),
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(workspaceHost("ordinary"), database, host)
          )
        )
      )
    )
  );

const run = (
  resolveGiftInvitation: NonNullable<HandlerOverrides["resolveGiftInvitation"]>,
  secret: string
) =>
  callPasses({ resolveGiftInvitation }, (client) =>
    client("Passes.resolveEntryPackGiftInvitation", { secret })
  );

const failedWith = (error: Readonly<Record<string, string | undefined>>) =>
  expect.objectContaining({
    _tag: "Failure",
    cause: expect.objectContaining({
      reasons: [
        expect.objectContaining({ error: expect.objectContaining(error) }),
      ],
    }),
  });

describe("Passes.resolveEntryPackGiftInvitation", () => {
  test("returns the invitation the anonymous gift link resolves to", async () => {
    const secrets: string[] = [];
    const exit = await run((secret) => {
      secrets.push(secret);
      return Effect.succeed({ orderId, email, holderAccountId });
    }, "gift-secret");

    expect(secrets).toEqual(["gift-secret"]);
    expect(exit).toEqual(
      expect.objectContaining({
        _tag: "Success",
        value: { orderId, email, holderAccountId },
      })
    );
  });

  test("an unusable link resolves to null", async () => {
    const exit = await run(() => Effect.succeed(undefined), "stale-secret");

    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: null })
    );
  });

  test("a ledger failure surfaces only as PassesUnavailable", async () => {
    const exit = await run(
      () =>
        Effect.fail(
          new SealedStateTokenError({
            code: "invalid-secret",
            message: "internal detail",
          })
        ),
      "gift-secret"
    );

    expect(JSON.stringify(exit)).not.toContain("internal detail");
    expect(exit).toEqual(failedWith({ _tag: "PassesUnavailable" }));
  });
});

const createdAt = new Date("2026-01-01T00:00:00Z");
const sessionCookie = (login: string) =>
  `__Secure-better-auth.session_token=${login}`;

/** A host whose sessions are named by their login, over its own settings. */
const sessionHost = ({
  user = {},
  failing = false,
  refusedHost = Layer.empty,
  onRead,
}: {
  readonly user?: {
    readonly emailVerified?: boolean;
    readonly deletionRequestedAt?: Date;
  };
  readonly failing?: boolean;
  readonly refusedHost?: Layer.Layer<never>;
  readonly onRead?: () => void;
} = {}) =>
  Layer.mergeAll(
    Layer.mock(ReviewAccounts)({
      isReviewAccount: () => Effect.succeed(false),
    }),
    Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async ({ headers }) => {
        onRead?.();
        if (failing) throw new Error("synthetic session outage");
        const login = headers.get("cookie")?.split("session_token=")[1] ?? "";
        return {
          user: {
            id: login,
            email: testEmailAddress(login),
            emailVerified: true,
            name: "",
            createdAt,
            updatedAt: createdAt,
            ...user,
          },
        };
      },
    }),
    configured({ WORKSPACE_DEPLOYMENT_STAGE: "production" }),
    refusedHost
  );

describe("Passes.entryPackGiftSignIn", () => {
  const ask = (
    options: Parameters<typeof callPasses>[2],
    invitation:
      | {
          orderId: typeof orderId;
          email: string;
          holderAccountId: typeof holderAccountId;
        }
      | undefined = { orderId, email, holderAccountId }
  ) =>
    callPasses(
      { resolveGiftInvitation: () => Effect.succeed(invitation) },
      (client) => client("Passes.entryPackGiftSignIn", { secret: "gift" }),
      options
    );
  const succeededWith = (value: typeof EntryPackGiftSignIn.Type) =>
    expect.objectContaining({ _tag: "Success", value });

  test("offers the gift's login to a signed-out visitor and to its holder, never naming the account", async () => {
    const guest = await ask({ host: sessionHost() });
    expect(guest).toEqual(
      succeededWith({ orderId, email, alreadySignedIn: false })
    );
    const holder = await ask({
      host: sessionHost(),
      cookie: sessionCookie(holderAccountId),
    });
    expect(holder).toEqual(
      succeededWith({ orderId, email, alreadySignedIn: true })
    );
    expect(JSON.stringify([guest, holder])).not.toContain(holderAccountId);
  });

  test("answers another customer, a leaving holder and a dead link alike", async () => {
    for (const answer of [
      await ask({
        host: sessionHost(),
        cookie: sessionCookie("another-customer"),
      }),
      await ask({
        host: sessionHost({ user: { deletionRequestedAt: createdAt } }),
        cookie: sessionCookie(holderAccountId),
      }),
      await callPasses(
        { resolveGiftInvitation: () => Effect.succeed(undefined) },
        (client) => client("Passes.entryPackGiftSignIn", { secret: "stale" }),
        { host: sessionHost(), cookie: sessionCookie(holderAccountId) }
      ),
    ]) {
      expect(answer).toEqual(succeededWith(null));
    }
  });

  test.each([
    ["an unreadable session", { failing: true }],
    ["an unverified email", { user: { emailVerified: false } }],
  ])("fails for %s instead of reading as signed out", async (_, session) => {
    expect(
      await ask({
        host: sessionHost(session),
        cookie: sessionCookie(holderAccountId),
      })
    ).toEqual(failedWith({ _tag: "PassesUnavailable" }));
  });

  test.each(refusedHosts)(
    "$name is refused before a session or the link is read",
    async ({ layer }) => {
      let reads = 0;
      const onRead = () => {
        reads += 1;
      };
      const exit = await callPasses(
        {
          resolveGiftInvitation: () =>
            Effect.sync(() => {
              onRead();
              return { orderId, email, holderAccountId };
            }),
        },
        (client) => client("Passes.entryPackGiftSignIn", { secret: "gift" }),
        {
          host: sessionHost({ refusedHost: layer, onRead }),
          cookie: sessionCookie(holderAccountId),
        }
      );
      expect(exit).toEqual(failedWith({ _tag: "PassesUnavailable" }));
      expect(reads).toBe(0);
    }
  );
});

describe("Passes.coworkBookingPasses on an ordinary host", () => {
  const noPasses = {
    bookingPasses: { packs: [], claimedDates: [] },
    passPurchaseOffered: true,
  };
  const ask = async (options: {
    readonly cookie?: string;
    readonly host: Layer.Layer<ReviewAccounts>;
  }) => {
    const database = await makeRecordingWorkspaceDatabase();
    const exit = await callPasses(
      {},
      (client) => client("Passes.coworkBookingPasses", {}),
      {
        ...options,
        database: Layer.merge(
          database.layer,
          makeRecordingAdvisoryLock().layer
        ),
      }
    );
    return { exit, statements: database.statements };
  };

  // No Dotypos settings exist here: the session alone identifies the holder.
  test("reads only the signed-in customer's passes, without Dotypos", async () => {
    const { exit, statements } = await ask({
      host: sessionHost(),
      cookie: sessionCookie("synthetic-holder"),
    });
    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: noPasses })
    );
    expect(statements.length).toBeGreaterThan(0);
    for (const { params } of statements) {
      expect(params).toContain("synthetic-holder");
    }
  });

  test("reads no passes for a visitor or an account awaiting deletion", async () => {
    for (const options of [
      { host: sessionHost() },
      {
        host: sessionHost({ user: { deletionRequestedAt: createdAt } }),
        cookie: sessionCookie("synthetic-holder"),
      },
    ]) {
      const { exit, statements } = await ask(options);
      expect(exit).toEqual(
        expect.objectContaining({ _tag: "Success", value: noPasses })
      );
      expect(statements).toEqual([]);
    }
  });

  test.each(refusedHosts)(
    "$name is refused before a session or any pass is read",
    async ({ layer }) => {
      let sessions = 0;
      const { exit, statements } = await ask({
        host: sessionHost({
          refusedHost: layer,
          onRead: () => {
            sessions += 1;
          },
        }),
        cookie: sessionCookie("synthetic-holder"),
      });
      expect(exit).toEqual(failedWith({ _tag: "PassesUnavailable" }));
      expect(sessions).toBe(0);
      expect(statements).toEqual([]);
    }
  );
});

describe("Passes.resendEntryPackInvitation", () => {
  test("queues the submitted order for the caller", async () => {
    const orders: string[] = [];
    const exit = await callPasses(
      {
        resendGiftInvitation: (submitted) => {
          orders.push(submitted);
          return Effect.succeed("queued");
        },
      },
      (client) => client("Passes.resendEntryPackInvitation", { orderId })
    );

    expect(orders).toEqual([orderId]);
    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "queued" })
    );
  });

  test("a review or signed-out standing answers unavailable", async () => {
    const exit = await callPasses(
      { resendGiftInvitation: () => Effect.succeed("unavailable") },
      (client) => client("Passes.resendEntryPackInvitation", { orderId })
    );

    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "unavailable" })
    );
  });

  test("an account refusal surfaces only as PassesUnavailable", async () => {
    const exit = await callPasses(
      {
        resendGiftInvitation: () =>
          Effect.fail(
            new CustomerAccountAccessError({
              reason: "link-required",
              linkReason: "deletion-requested",
            })
          ),
      },
      (client) => client("Passes.resendEntryPackInvitation", { orderId })
    );

    expect(exit).toEqual(failedWith({ _tag: "PassesUnavailable" }));
  });

  test("rejects a malformed order ID before the handler runs", async () => {
    const orders: string[] = [];
    const exit = await callPasses(
      {
        resendGiftInvitation: (submitted) => {
          orders.push(submitted);
          return Effect.succeed("queued");
        },
      },
      (client) =>
        client("Passes.resendEntryPackInvitation", { orderId: "not-a-uuid" })
    );

    expect(exit).toEqual(expect.objectContaining({ _tag: "Failure" }));
    expect(orders).toEqual([]);
  });
});

describe("Passes.cancelUnlimitedAutoRenewal", () => {
  test("cancels the submitted order's renewal", async () => {
    const orders: string[] = [];
    const exit = await callPasses(
      {
        cancelAutoRenewal: (submitted) => {
          orders.push(submitted);
          return Effect.succeed("cancelled");
        },
      },
      (client) => client("Passes.cancelUnlimitedAutoRenewal", { orderId })
    );

    expect(orders).toEqual([orderId]);
    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "cancelled" })
    );
  });

  test("a renewal the caller does not own answers unavailable", async () => {
    const exit = await callPasses(
      { cancelAutoRenewal: () => Effect.succeed("unavailable") },
      (client) => client("Passes.cancelUnlimitedAutoRenewal", { orderId })
    );

    expect(exit).toEqual(
      expect.objectContaining({ _tag: "Success", value: "unavailable" })
    );
  });

  test.each([
    {
      refusal: new CustomerAccountAccessError({ reason: "unauthenticated" }),
      expected: { reason: "unauthenticated" },
    },
    {
      refusal: new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      }),
      expected: { reason: "link-required", linkReason: "deletion-requested" },
    },
  ])(
    "keeps the account refusal $expected.reason",
    async ({ refusal, expected }) => {
      const exit = await callPasses(
        { cancelAutoRenewal: () => Effect.fail(refusal) },
        (client) => client("Passes.cancelUnlimitedAutoRenewal", { orderId })
      );

      expect(exit).toEqual(
        failedWith({ _tag: "AccountAccessRefused", ...expected })
      );
    }
  );
});
