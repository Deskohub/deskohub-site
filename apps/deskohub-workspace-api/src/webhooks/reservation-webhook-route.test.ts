import { afterEach, expect, test } from "bun:test";
import { ReservationAccessStorageError } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.repository";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import {
  Cause,
  ConfigProvider,
  type Duration,
  Effect,
  Exit,
  Layer,
  Option,
} from "effect";
import { call, disposeServers, serve } from "../worker-route.test-utils";
import {
  ReservationAccessReconciler,
  reservationWebhookRoutes,
} from "./reservation-webhook-route";

const secret = "synthetic-reservation-webhook-secret";
const environment = { DOTYPOS_RESERVATION_WEBHOOK_SECRET: secret };
const path = "/webhooks/reservation";

/** Ids whose reconciliation finished, in completion order. */
const reconciled: string[] = [];
/** Whether each reconciliation could queue the website's cache refresh. */
const invalidations: boolean[] = [];
const failing = new Set<string>();
let reconcileDelay: Duration.Input = "5 millis";

const reconciler = Layer.succeed(ReservationAccessReconciler, {
  reconcile: (id) =>
    Effect.sleep(reconcileDelay).pipe(
      Effect.andThen(Effect.serviceOption(CacheInvalidation)),
      Effect.flatMap((cache) => {
        invalidations.push(Option.isSome(cache));
        return failing.has(id)
          ? Effect.fail(
              new ReservationAccessStorageError({
                operation: "load",
                message: "synthetic storage failure",
              })
            )
          : Effect.sync(() => {
              reconciled.push(id);
            });
      })
    ),
});

const cacheInvalidation = Layer.succeed(CacheInvalidation, {
  invalidate: () => Effect.void,
});

const deliver = (
  query: string,
  body = '[{"reservationid":123}]',
  env: Record<string, string> = environment,
  init: RequestInit = {}
) =>
  call(
    `${path}${query}`,
    serve(reservationWebhookRoutes(reconciler, cacheInvalidation), env),
    { method: "POST", body, ...init }
  );

afterEach(async () => {
  reconciled.length = 0;
  invalidations.length = 0;
  failing.clear();
  reconcileDelay = "5 millis";
  await disposeServers();
});

test("reconciles each named id before it answers 202", async () => {
  const response = await deliver(
    `?secret=${secret}`,
    '[{"reservationid":9223372036854775807},{"reservationid":123},{"reservationid":123}]'
  );

  expect(response.status).toBe(202);
  expect(await response.text()).toBe("");
  expect(reconciled.toSorted()).toEqual(["123", "9223372036854775807"]);
  expect(invalidations).toEqual([true, true]);
});

test("finishes every id when the caller hangs up", async () => {
  reconcileDelay = "50 millis";
  const caller = new AbortController();
  const response = deliver(
    `?secret=${secret}`,
    '[{"reservationid":123}]',
    environment,
    { signal: caller.signal }
  );
  await Bun.sleep(10);
  caller.abort();
  await response.catch(() => undefined);
  await Bun.sleep(80);

  expect(reconciled).toEqual(["123"]);
});

test("answers 500 when the reconciler cannot be built", async () => {
  const response = await call(
    `${path}?secret=${secret}`,
    serve(
      reservationWebhookRoutes(
        Layer.effect(
          ReservationAccessReconciler,
          Effect.fail("synthetic missing configuration")
        ),
        cacheInvalidation
      ),
      environment
    ),
    { method: "POST", body: '[{"reservationid":123}]' }
  );

  expect(response.status).toBe(500);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});

test("answers 202 when one id's reconciliation fails", async () => {
  failing.add("123");
  const response = await deliver(
    `?secret=${secret}`,
    '[{"reservationid":123},{"reservationid":456}]'
  );

  expect(response.status).toBe(202);
  expect(reconciled).toEqual(["456"]);
});

test.each([
  ["no secret", "", environment],
  ["a wrong secret", "?secret=incorrect", environment],
  ["no configured secret", `?secret=${secret}`, {}],
])("refuses a delivery with %s", async (_, query, env) => {
  const response = await deliver(query, undefined, env);

  expect(response.status).toBe(401);
  expect(await response.text()).toBe("");
  expect(reconciled).toEqual([]);
});

test.each(["not json", "[]", '[{"reservationid":123},{}]'])(
  "refuses a malformed body (%s)",
  async (body) => {
    const response = await deliver(`?secret=${secret}`, body);

    expect(response.status).toBe(400);
    expect(reconciled).toEqual([]);
  }
);

/**
 * Placeholder provider config, enough for the reconciler to build with every
 * service it needs. Nothing connects.
 */
const placeholderConfig = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  IGLOOHOME_API_URL: "https://igloohome.example.test",
  IGLOOHOME_AUTH_URL: "https://auth.igloohome.example.test",
  IGLOOHOME_CLIENT_ID: "client",
  IGLOOHOME_CLIENT_SECRET: "secret",
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
  DATABASE_URL: "postgres://user:pass@127.0.0.1:1/db",
  DOTYPOS_API_URL: "https://dotypos.example.test",
  DOTYPOS_BRANCH_ID: "branch",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "secret",
  DOTYPOS_CLOUD_ID: "cloud",
  DOTYPOS_EMPLOYEE_ID: "employee",
  DOTYPOS_REFRESH_TOKEN: "token",
};

test("the deployment's reconciler builds from provider config alone", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(ReservationAccessReconciler.Live)).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(placeholderConfig))
      )
    )
  );

  expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toBe("");
});
