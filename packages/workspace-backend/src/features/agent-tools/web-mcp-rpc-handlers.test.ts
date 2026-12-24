import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { getQuoteResultSchema } from "@deskohub/workspace-domain/features/agent-tools/get-quote.schema";
import { layerCallerContextClient } from "@deskohub/workspace-rpc";
import {
  WebMcpPrepareQuoteResult,
  WebMcpRpcs,
} from "@deskohub/workspace-rpc/web-mcp";
import {
  ConfigProvider,
  DateTime,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import {
  RequestBudget,
  RequestBudgetSpend,
} from "../../shared/backend/request-budget/request-budget.service";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { makeWebMcpRpcHandlers } from "./web-mcp-rpc-handlers";

// A pool that never connects: every stubbed call issues no query.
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
      applicationName: "web-mcp-rpc-handlers-test",
    })
  )
);

const activeSession = {
  accountId: customerAccountIdSchema.make("synthetic-web-mcp-holder"),
  email: testEmailAddress("web-mcp-holder"),
  deletionRequested: false,
  displayName: null,
  accountCreatedAt: Temporal.Instant.fromEpochMilliseconds(0),
  accountUpdatedAt: Temporal.Instant.fromEpochMilliseconds(0),
};

const unreadStanding = Effect.die("The preparation reads only requireActive.");

const account = (standing: "active" | CustomerAccountAccessError["reason"]) =>
  Layer.succeed(CurrentCustomerAccount, {
    peek: unreadStanding,
    resolve: unreadStanding,
    requireActive:
      standing === "active"
        ? Effect.sync(() => activeSession)
        : Effect.fail(
            standing === "link-required"
              ? new CustomerAccountAccessError({
                  reason: standing,
                  linkReason: "deletion-requested",
                })
              : new CustomerAccountAccessError({ reason: standing })
          ),
  });

const budget = (spend: RequestBudgetSpend) =>
  Layer.succeed(RequestBudget, { spend: () => Effect.succeed(spend) });

const sealingConfiguration = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  })
);

const prepareQuote = (
  dependencies: {
    readonly standing: Parameters<typeof account>[0];
    readonly spend: RequestBudgetSpend;
    readonly passesReleased?: boolean;
  },
  payload: { readonly input: Schema.Json }
) =>
  Effect.runPromise(
    RpcTest.makeClient(WebMcpRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        client("WebMcp.prepareQuote", {
          ...payload,
          // An older website's answer, which the backend's own switch overrules.
          release: { coworkPasses: true, overnight: true },
        })
      ),
      Effect.exit,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          makeWebMcpRpcHandlers(
            Layer.merge(
              account(dependencies.standing),
              budget(dependencies.spend)
            )
          ),
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(
          Layer.provide([
            untouchedDatabase,
            dependencies.passesReleased === false
              ? onlyReleased("overnight_stays")
              : onlyReleased("cowork_passes", "overnight_stays"),
          ]),
          Layer.provideMerge(sealingConfiguration)
        )
      )
    )
  );

const failedWith = (tag: string) =>
  expect.objectContaining({
    _tag: "Failure",
    cause: expect.objectContaining({
      reasons: [
        expect.objectContaining({
          error: expect.objectContaining({ _tag: tag }),
        }),
      ],
    }),
  });

const granted = RequestBudgetSpend.Granted();

describe("WebMcp.prepareQuote", () => {
  test("closed pass funding refuses before reading the session", async () => {
    const exit = await prepareQuote(
      { standing: "unauthenticated", spend: granted, passesReleased: false },
      { input: null }
    );

    expect(exit).toEqual(failedWith("WebMcpPassesClosed"));
  });

  test.each([
    ["unauthenticated", "WebMcpCustomerUnauthorized"],
    ["unverified-email", "WebMcpCustomerUnauthorized"],
    ["link-required", "WebMcpCustomerUnauthorized"],
    ["unavailable", "WebMcpUnavailable"],
  ] as const)("a %s session fails with %s", async (standing, tag) => {
    const exit = await prepareQuote(
      { standing, spend: granted },
      { input: null }
    );

    expect(exit).toEqual(failedWith(tag));
  });

  test("a spent call budget answers the rate-limited refusal", async () => {
    const exit = await prepareQuote(
      {
        standing: "active",
        spend: RequestBudgetSpend.Exhausted({
          retryAt: DateTime.makeUnsafe(0),
        }),
      },
      { input: { locale: "cs-CZ" } }
    );

    expect(exit).toEqual(
      expect.objectContaining({
        _tag: "Success",
        value: {
          _tag: "Refused",
          error: expect.objectContaining({ code: "rate_limited" }),
        },
      })
    );
  });

  test("an unreadable form body answers the invalid-input refusal", async () => {
    const exit = await prepareQuote(
      { standing: "active", spend: granted },
      { input: null }
    );

    expect(exit).toEqual(
      expect.objectContaining({
        _tag: "Success",
        value: {
          _tag: "Refused",
          error: expect.objectContaining({ code: "invalid_input" }),
        },
      })
    );
  });

  test("the contract carries every field of a funded quote", () => {
    const quote = {
      ...getQuoteResultSchema.make({
        family: "table",
        total: { amount: 450, currency: "CZK" },
        regular_price: { amount: 500, currency: "CZK" },
        discount: { amount: 50, currency: "CZK" },
        lines: [
          {
            type: "table-base",
            seats: 4,
            amount: { amount: 300, currency: "CZK" },
          },
          {
            type: "table-usage",
            duration_minutes: 90,
            amount: { amount: 200, currency: "CZK" },
          },
        ],
        quoted_at: "2026-06-10T08:00:00Z",
        note: "Synthetic note",
        reservation_url: "https://workspace.example.test/reservation",
      }),
      advertised_price_token: "synthetic.iv.ciphertext.tag",
    };
    const roundTrip = Schema.decodeUnknownSync(WebMcpPrepareQuoteResult)(
      Schema.encodeSync(WebMcpPrepareQuoteResult)({ _tag: "Quoted", quote })
    );

    expect(roundTrip).toEqual({ _tag: "Quoted", quote });
  });
});
