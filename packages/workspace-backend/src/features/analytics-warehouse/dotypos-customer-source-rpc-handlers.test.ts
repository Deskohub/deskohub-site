import { describe, expect, test } from "bun:test";
import {
  type CustomerChanges,
  type DotyposReadFailure,
  DotyposRejected,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import {
  DotyposCustomerExportBudgetSpent,
  DotyposCustomerExportBudgetUnavailable,
  DotyposCustomerSourceDisabled,
  DotyposCustomerSourceUnauthorized,
  DotyposCustomerSourceUnavailable,
  DotyposCustomersRateLimited,
  DotyposCustomersUnavailable,
  InvalidDotyposCustomerSourceQuery,
} from "@deskohub/workspace-rpc/analytics-warehouse";
import {
  ConfigProvider,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
} from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import {
  RequestBudget,
  type RequestBudgetSpend,
  RequestBudgetUnavailable,
} from "../../shared/backend/request-budget/request-budget.service";
import {
  readDotyposCustomerSource,
  serveDotyposCustomerSource,
} from "./dotypos-customer-source";
import { DotyposCustomerSourceAccess } from "./dotypos-customer-source-access";

const sourceToken = "synthetic-source-token-0123456789abcdef";
const authorization = Redacted.make(`Bearer ${sourceToken}`);

const read = (input: {
  readonly request?: Parameters<typeof readDotyposCustomerSource>[0];
  readonly token?: Option.Option<string>;
  readonly budget?: Effect.Effect<RequestBudgetSpend, RequestBudgetUnavailable>;
  readonly changes?: Effect.Effect<CustomerChanges, DotyposReadFailure>;
}) =>
  Effect.runPromiseExit(
    readDotyposCustomerSource(input.request ?? { authorization }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(DotyposCustomerSourceAccess, {
            token: Option.map(
              input.token ?? Option.some(sourceToken),
              Redacted.make
            ),
          }),
          Layer.succeed(RequestBudget, {
            spend: () => input.budget ?? Effect.succeed({ _tag: "Granted" }),
          }),
          DotyposServiceMock({
            listCustomerChanges: () =>
              input.changes ??
              Effect.succeed({ customers: [], hasMore: false }),
          })
        )
      )
    )
  );

describe("readDotyposCustomerSource failures", () => {
  test("answers each failure with its own contract error", async () => {
    expect(await read({ token: Option.none() })).toEqual(
      Exit.fail(new DotyposCustomerSourceDisabled())
    );
    expect(await read({ request: {} })).toEqual(
      Exit.fail(new DotyposCustomerSourceUnauthorized())
    );
    expect(
      await read({ request: { authorization, since: "not-a-date" } })
    ).toEqual(Exit.fail(new InvalidDotyposCustomerSourceQuery()));
    expect(
      await read({
        budget: Effect.map(DateTime.now, (now) => ({
          _tag: "Exhausted",
          retryAt: DateTime.add(now, { seconds: 90 }),
        })),
      })
    ).toEqual(
      Exit.fail(new DotyposCustomerExportBudgetSpent({ retryAfterSeconds: 90 }))
    );
    expect(
      await read({
        budget: Effect.fail(
          new RequestBudgetUnavailable({ key: "synthetic", cause: "synthetic" })
        ),
      })
    ).toEqual(Exit.fail(new DotyposCustomerExportBudgetUnavailable()));
    expect(
      await read({
        changes: Effect.fail(
          new DotyposUnavailable({
            operation: "listCustomerChanges",
            reason: "rate-limited",
          })
        ),
      })
    ).toEqual(
      Exit.fail(new DotyposCustomersRateLimited({ retryAfterSeconds: 60 }))
    );
    expect(
      await read({
        changes: Effect.fail(
          new DotyposRejected({
            operation: "listCustomerChanges",
            reason: "invalid-request",
          })
        ),
      })
    ).toEqual(Exit.fail(new DotyposCustomersUnavailable()));
  });

  test("serves a page once authorized", async () => {
    expect(await read({})).toEqual(
      Exit.succeed({ results: [], next_cursor: "dated" })
    );
  });
});

describe("serveDotyposCustomerSource", () => {
  // Its own pool, which connects lazily, so an unreachable database is enough
  // and no other test's shared pool is touched.
  const unreachableDatabase = Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ).pipe(
    Layer.provide(
      databasePostgresLayer({
        connectionString:
          "postgresql://postgres@127.0.0.1:1/postgres?sslmode=disable",
        maxConnections: 1,
        applicationName: "dotypos-customer-source-test",
      })
    )
  );

  test("answers DotyposCustomerSourceUnavailable when its configuration is invalid", async () => {
    const exit = await Effect.runPromiseExit(
      serveDotyposCustomerSource({}).pipe(
        Effect.provide(unreachableDatabase),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            WORKSPACE_DEPLOYMENT_STAGE: "production",
            // Shorter than 32 characters. The Dotypos adapter is shared per
            // process, so another test may already have built it.
            ANALYTICS_WAREHOUSE_SOURCE_TOKEN: "too-short",
          })
        )
      )
    );

    expect(exit).toEqual(Exit.fail(new DotyposCustomerSourceUnavailable()));
  });
});
