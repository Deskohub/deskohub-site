import { afterAll, describe, expect, test } from "bun:test";
import {
  CallerContextLive,
  CheckoutRpcHandlers,
} from "@deskohub/workspace-backend";
import {
  paymentAttempts,
  workspaceReservations,
} from "@deskohub/workspace-backend/db/schema";
import { mockPaymentSessions } from "@deskohub/workspace-backend/db/schema/mock-payment-sessions";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import {
  createReservationAccessCookieCapability,
  issueReservationAccessCookie,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-cookie";
import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  CheckoutRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { eq } from "drizzle-orm";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  findReservationOrderId,
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const testDatabase =
  await createWorkspacePostgresSuiteDatabase("reopen_payment_rpc");
afterAll(async () => {
  await testDatabase?.close();
});

const locale = "en-US";
const providerRedirectUrl = "https://payments.example.test/hosted";
const cookieSecret = Buffer.alloc(32, 7).toString("base64url");

const configuration = (stage: "preview" | "production", nexiOrigin?: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown(
      nexiOrigin === undefined
        ? {
            WORKSPACE_DEPLOYMENT_STAGE: stage,
            RESERVATION_ACCESS_TOKEN_SECRET: cookieSecret,
          }
        : {
            WORKSPACE_DEPLOYMENT_STAGE: stage,
            NEXI_API_ORIGIN: nexiOrigin,
            NEXI_API_KEY: "synthetic-api-key",
            RESERVATION_ACCESS_TOKEN_SECRET: cookieSecret,
          }
    )
  );

const accessCookieFor = (orderId: WorkspaceReservationId) =>
  Effect.runPromise(
    createReservationAccessCookieCapability({ orderId, locale }).pipe(
      Effect.flatMap((capability) =>
        issueReservationAccessCookie({ orderId, capability })
      ),
      Effect.map(({ name, value }) => `${name}=${value}`),
      Effect.provide(configuration("preview"))
    )
  );

const reopen = (options: {
  orderId: WorkspaceReservationId;
  cookie: string;
  stage: "preview" | "production";
  nexiOrigin?: string;
  mockPayments?: true;
  accountId?: string;
}) => {
  const database = requireTestDatabase(testDatabase);
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () =>
      options.accountId
        ? {
            user: {
              id: options.accountId,
              email: ["synthetic", "example.test"].join("@"),
              emailVerified: true,
              name: "Synthetic reviewer",
              createdAt: new Date(0),
              updatedAt: new Date(0),
            },
          }
        : null,
  });
  const caller = layerCallerContextClient({
    correlationId: crypto.randomUUID(),
    locale,
    clientAddress: Option.none(),
    userAgent: Option.none(),
    cookie: options.cookie,
  });
  return Effect.runPromise(
    RpcTest.makeClient(CheckoutRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        client(
          "Checkout.reopenPaymentPage",
          options.mockPayments
            ? { orderId: options.orderId, mockPayments: true }
            : { orderId: options.orderId }
        )
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(CheckoutRpcHandlers, CallerContextLive, caller)
      ),
      Effect.provide(session),
      Effect.provide(StandaloneBackendHost),
      Effect.provide(
        Layer.merge(
          database.layer,
          WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool)
        )
      ),
      Effect.provide(configuration(options.stage, options.nexiOrigin))
    )
  );
};

const seedPending = async (provider: "mock" | "nexi", ageMinutes: number) => {
  const { db } = requireTestDatabase(testDatabase);
  const reservation = await Effect.runPromise(
    workspaceFixtures(db).reservation({
      stage: { reservation: "held", payment: "pending" },
    })
  );
  const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
  const providerOrderId = `${provider}-${attemptId}`;
  if (provider === "mock") {
    await Effect.runPromise(
      db.insert(mockPaymentSessions).values({
        paymentId: providerOrderId,
        capabilityHash: "synthetic-proof",
        amountMinor: 29000,
        currency: "CZK",
        returnUrl: providerRedirectUrl,
      })
    );
  }
  await Effect.runPromise(
    db.insert(paymentAttempts).values({
      id: attemptId,
      orderId: Option.getOrThrow(findReservationOrderId(reservation.id)),
      workspaceReservationId: reservation.id,
      provider,
      providerOrderId,
      securityToken: "synthetic-proof",
      state: "pending",
      amountValue: 29000,
      amountExponent: 2,
      currency: "CZK",
      providerRedirectUrl,
      providerOrderCreatedAt: Temporal.Now.instant().subtract({
        minutes: ageMinutes,
      }),
    })
  );
  await Effect.runPromise(
    db
      .update(workspaceReservations)
      .set({ activePaymentAttemptId: attemptId })
      .where(eq(workspaceReservations.id, reservation.id))
  );
  return reservation.id;
};

describe.skipIf(testDatabase === null)("Checkout.reopenPaymentPage RPC", () => {
  test("reopens mock payments without Nexi settings only in an opted-in preview", async () => {
    const orderId = await seedPending("mock", 0);
    const cookie = await accessCookieFor(orderId);
    expect(
      await reopen({ orderId, cookie, stage: "preview", mockPayments: true })
    ).toEqual({
      result: { state: "opened", providerRedirectUrl },
      invalidated: [],
    });
    for (const input of [
      { stage: "preview" },
      { stage: "production", mockPayments: true },
    ] as const) {
      expect(await reopen({ orderId, cookie, ...input })).toEqual({
        result: { state: "closed", reason: "window_elapsed" },
        invalidated: [],
      });
    }
  });

  test("waits for a slow preview Nexi lookup past the provisional window", async () => {
    const orderId = await seedPending("nexi", 7);
    const cookie = await accessCookieFor(orderId);
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(7_000);
        return Response.json({
          orderId: "synthetic-provider-order",
          operations: [],
        });
      },
    });
    try {
      expect(
        await reopen({
          orderId,
          cookie,
          stage: "preview",
          nexiOrigin: provider.url.origin,
        })
      ).toEqual({
        result: { state: "opened", providerRedirectUrl },
        invalidated: [],
      });
    } finally {
      await provider.stop(true);
    }
  }, 15_000);

  test("reports a review account link failure instead of hiding it as a missing reservation", async () => {
    const { db } = requireTestDatabase(testDatabase);
    const { accountId } = await Effect.runPromise(
      workspaceFixtures(db).account("reopen-review", { review: true })
    );
    const orderId = await seedPending("mock", 0);
    await expect(
      reopen({
        orderId,
        cookie: "__Secure-better-auth.session_token=synthetic-session",
        stage: "preview",
        accountId,
      })
    ).rejects.toMatchObject({ _tag: "PayStateRejected" });
  });

  test("reports a failed sandbox ownership read for a missing reservation", async () => {
    const { db, pool } = requireTestDatabase(testDatabase);
    const { accountId } = await Effect.runPromise(
      workspaceFixtures(db).account("reopen-sandbox-read", { review: true })
    );
    // This suite owns the disposable database. Removing the lookup target
    // exercises the same query error the RPC must surface as a typed failure.
    await pool.query(
      "ALTER TABLE review_account_holds RENAME TO unavailable_review_account_holds"
    );
    try {
      await expect(
        reopen({
          orderId: workspaceReservationIdSchema.make(crypto.randomUUID()),
          cookie: "__Secure-better-auth.session_token=synthetic-session",
          stage: "preview",
          accountId,
        })
      ).rejects.toMatchObject({ _tag: "PayStateRejected" });
    } finally {
      await pool.query(
        "ALTER TABLE unavailable_review_account_holds RENAME TO review_account_holds"
      );
    }
  });
});
