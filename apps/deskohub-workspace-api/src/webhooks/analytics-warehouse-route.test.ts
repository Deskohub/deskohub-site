import { afterEach, expect, test } from "bun:test";
import {
  type CustomerChanges,
  type DotyposReadFailure,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { readDotyposCustomerSource } from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source";
import { DotyposCustomerSourceAccess } from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source-access";
import {
  RequestBudget,
  type RequestBudgetSpend,
  RequestBudgetUnavailable,
} from "@deskohub/workspace-backend/shared/backend/request-budget/request-budget.service";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { workspaceHttpRouterOptions } from "../http-server";
import { dotyposCustomerSourceRoute } from "./analytics-warehouse-route";

const sourceToken = "synthetic-analytics-warehouse-source-token";
const url = "http://localhost/analytics-warehouse/dotypos-customers";

let stage = "production";
let dotyposReads = 0;
let changes: Effect.Effect<CustomerChanges, DotyposReadFailure> =
  Effect.succeed({ customers: [], hasMore: false });
let budget: Effect.Effect<RequestBudgetSpend, RequestBudgetUnavailable> =
  Effect.succeed({ _tag: "Granted" });

afterEach(() => {
  stage = "production";
  dotyposReads = 0;
  changes = Effect.succeed({ customers: [], hasMore: false });
  budget = Effect.succeed({ _tag: "Granted" });
});

/** The real source over a stubbed budget and Dotypos, with this test's stage. */
const server = HttpRouter.toWebHandler(
  dotyposCustomerSourceRoute((request) =>
    readDotyposCustomerSource(request).pipe(
      Effect.provide(
        Layer.mergeAll(
          DotyposCustomerSourceAccess.FromConfig,
          Layer.succeed(RequestBudget, { spend: () => budget }),
          DotyposServiceMock({
            listCustomerChanges: () => {
              dotyposReads++;
              return changes;
            },
          })
        )
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          WORKSPACE_DEPLOYMENT_STAGE: stage,
          ANALYTICS_WAREHOUSE_SOURCE_TOKEN: sourceToken,
        })
      ),
      Effect.catchTags({ ConfigError: Effect.die, SchemaError: Effect.die })
    )
  ),
  workspaceHttpRouterOptions
);

const pull = (authorization: string | null = `Bearer ${sourceToken}`) =>
  server.handler(
    new Request(url, {
      headers: authorization === null ? {} : { authorization },
    })
  );

test("serves a page as private JSON for PostHog's token", async () => {
  const response = await pull();

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({ results: [] });
  expect(dotyposReads).toBe(1);
});

for (const [name, authorization] of [
  ["a missing token", null],
  ["a wrong token", `Bearer ${sourceToken}x`],
] as const) {
  test(`asks for a bearer token without reading Dotypos for ${name}`, async () => {
    const response = await pull(authorization);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(dotyposReads).toBe(0);
  });
}

for (const nonProduction of ["preview", "development"]) {
  test(`stays disabled on ${nonProduction} even with the token`, async () => {
    stage = nonProduction;

    const response = await pull();

    expect(response.status).toBe(404);
    expect(dotyposReads).toBe(0);
  });
}

test("passes a Dotypos rate limit on with Retry-After", async () => {
  changes = Effect.fail(
    new DotyposUnavailable({
      operation: "listCustomerChanges",
      reason: "rate-limited",
      httpStatus: 429,
    })
  );

  const response = await pull();

  expect(response.status).toBe(429);
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});

test("answers 502 when Dotypos fails", async () => {
  changes = Effect.fail(
    new DotyposUnavailable({
      operation: "listCustomerChanges",
      reason: "server",
    })
  );

  expect((await pull()).status).toBe(502);
});

test("answers 503 when the export budget is unavailable", async () => {
  budget = Effect.fail(
    new RequestBudgetUnavailable({ key: "synthetic", cause: undefined })
  );

  const response = await pull();

  expect(response.status).toBe(503);
  expect(dotyposReads).toBe(0);
});

test("reads its configuration from the service's layers", async () => {
  const configured = HttpRouter.toWebHandler(
    dotyposCustomerSourceRoute((request) =>
      readDotyposCustomerSource(request).pipe(
        Effect.provide(
          Layer.mergeAll(
            DotyposCustomerSourceAccess.FromConfig,
            Layer.succeed(RequestBudget, { spend: () => budget }),
            DotyposServiceMock({ listCustomerChanges: () => changes })
          )
        ),
        Effect.catchTags({ ConfigError: Effect.die, SchemaError: Effect.die })
      )
    ).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            WORKSPACE_DEPLOYMENT_STAGE: "production",
            ANALYTICS_WAREHOUSE_SOURCE_TOKEN: sourceToken,
          })
        )
      )
    ),
    workspaceHttpRouterOptions
  );
  try {
    const response = await configured.handler(
      new Request(url, { headers: { authorization: `Bearer ${sourceToken}` } })
    );
    expect(response.status).toBe(200);
  } finally {
    await configured.dispose();
  }
});
