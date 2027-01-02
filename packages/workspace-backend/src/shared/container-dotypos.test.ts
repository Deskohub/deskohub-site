import { describe, expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import {
  layerCallerContextClient,
  ReservationAvailabilityRpcs,
} from "@deskohub/workspace-rpc";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { RpcTest } from "effect/rpc";
import { TestClock } from "effect/testing";
import { WorkspaceDatabase } from "../db/database.service";
import { makeTestDatabaseClient } from "../db/recording-database.test-utils";
import { StandaloneHostFeatureFlagSources } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { ReservationAvailabilityRpcHandlers } from "../features/reservation/availability-rpc-handlers";
import { CallerContextLive } from "../workspace-rpc-handlers";
import { ContainerDotypos } from "./container-dotypos";
import {
  capturedCloudLog,
  expectNothingPersonal,
  personal,
} from "./testing/cloud-log-fixtures";

const dotyposEnvironment = {
  DOTYPOS_API_URL: "https://dotypos.test.invalid/v2",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "client-secret",
  DOTYPOS_CLOUD_ID: "2",
  DOTYPOS_EMPLOYEE_ID: "3",
  DOTYPOS_REFRESH_TOKEN: "refresh-token",
};

const table = {
  id: "101",
  _cloudId: "2",
  name: "Desk 1",
  seats: "1",
};

const withEnvironment = (env: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env })
  );

const asFetch = (
  handler: (request: Request) => Response | Promise<Response>
): typeof globalThis.fetch =>
  Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      handler(input instanceof Request ? input : new Request(input, init)),
    { preconnect: globalThis.fetch.preconnect }
  );

const unusedDatabase = Layer.effect(
  WorkspaceDatabase,
  makeTestDatabaseClient(
    Effect.die(
      new Error("Unexpected database access during tables availability test")
    )
  ).pipe(Effect.map(WorkspaceDatabase.make))
);

const availabilityClient = () =>
  RpcTest.makeClient(ReservationAvailabilityRpcs).pipe(
    Effect.provide(
      Layer.mergeAll(
        ReservationAvailabilityRpcHandlers.pipe(
          Layer.provide(
            Layer.merge(unusedDatabase, StandaloneHostFeatureFlagSources)
          )
        ),
        CallerContextLive,
        layerCallerContextClient({
          correlationId: crypto.randomUUID(),
          locale: "cs-CZ",
          clientAddress: Option.none(),
          userAgent: Option.none(),
        })
      )
    )
  );

describe("ContainerDotypos process-wide sign-in sharing", () => {
  const clockRuntime = ManagedRuntime.make(TestClock.layer());

  const runWithFetch = <A, E>(
    effect: Effect.Effect<A, E>,
    fetchMock: typeof globalThis.fetch,
    env: Record<string, string> = dotyposEnvironment
  ) =>
    clockRuntime.runPromise(
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetchMock),
        withEnvironment(env)
      )
    );

  test("does not keep a failed configuration build", async () => {
    const { DOTYPOS_REFRESH_TOKEN: _, ...missingRefreshToken } =
      dotyposEnvironment;
    const failed = await clockRuntime.runPromiseExit(
      Effect.service(DotyposService).pipe(
        Effect.provide(ContainerDotypos),
        withEnvironment(missingRefreshToken)
      )
    );
    expect(Exit.isFailure(failed)).toBe(true);

    const recovered = await clockRuntime.runPromiseExit(
      Effect.service(DotyposService).pipe(
        Effect.provide(ContainerDotypos),
        withEnvironment(dotyposEnvironment)
      )
    );
    expect(Exit.isSuccess(recovered)).toBe(true);
  });

  test("does not keep a failed sign-in", async () => {
    let signIns = 0;
    const failingSignIn = asFetch((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/signin/token") {
        signIns += 1;
        return Response.json(
          { error: "unauthorized", error_description: "", code: 401 },
          { status: 401 }
        );
      }
      return new Response("Unexpected", { status: 500 });
    });

    const firstFailure = await runWithFetch(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* availabilityClient();
          return yield* client["ReservationAvailability.tables"]().pipe(
            Effect.result
          );
        })
      ),
      failingSignIn
    );

    expect(firstFailure._tag).toBe("Failure");
    expect(signIns).toBe(1);
  });

  test("five availability checks in a row on one instance cause one sign-in", async () => {
    let signIns = 0;
    let tableReads = 0;
    const seenAuthorizations: (string | null)[] = [];
    const fetchMock = asFetch((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/signin/token") {
        signIns += 1;
        return Response.json({ accessToken: `access-token-${signIns}` });
      }
      if (pathname === "/v2/clouds/2/tables") {
        tableReads += 1;
        seenAuthorizations.push(request.headers.get("authorization"));
        return Response.json({ data: [table] });
      }
      return new Response("Not found", { status: 404 });
    });

    const results = await runWithFetch(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* availabilityClient();
          const answers = [];
          for (let i = 0; i < 5; i += 1) {
            answers.push(yield* client["ReservationAvailability.tables"]());
          }
          return answers;
        })
      ),
      fetchMock
    );

    expect(results).toHaveLength(5);
    expect(tableReads).toBe(5);
    expect(signIns).toBe(1);
    expect(seenAuthorizations).toEqual(Array(5).fill("Bearer access-token-1"));
  });

  test("a refused or revoked token causes one new sign-in, not a loop", async () => {
    let signIns = 0;
    let tableReads = 0;
    const seenAuthorizations: (string | null)[] = [];
    const fetchMock = asFetch((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/signin/token") {
        signIns += 1;
        return Response.json({ accessToken: `renewed-token-${signIns}` });
      }
      if (pathname === "/v2/clouds/2/tables") {
        tableReads += 1;
        const auth = request.headers.get("authorization");
        seenAuthorizations.push(auth);
        if (auth === "Bearer access-token-1") {
          return Response.json(
            { error: "unauthorized", error_description: "", code: 401 },
            { status: 401 }
          );
        }
        return Response.json({ data: [table] });
      }
      return new Response("Not found", { status: 404 });
    });

    const [revoked, renewed, reused] = await runWithFetch(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* availabilityClient();
          const first = yield* client["ReservationAvailability.tables"]().pipe(
            Effect.result
          );
          const second = yield* client["ReservationAvailability.tables"]();
          const third = yield* client["ReservationAvailability.tables"]();
          return [first, second, third] as const;
        })
      ),
      fetchMock
    );

    expect(revoked._tag).toBe("Failure");
    expect(renewed).toHaveLength(1);
    expect(reused).toHaveLength(1);
    expect(signIns).toBe(1);
    expect(tableReads).toBe(3);
    expect(seenAuthorizations).toEqual([
      "Bearer access-token-1",
      "Bearer renewed-token-1",
      "Bearer renewed-token-1",
    ]);

    // Even when Dotypos continues to reject the fresh token, each call fails
    // once without retrying into a sign-in loop.
    let persistentSignIns = 0;
    let persistentTableReads = 0;
    const alwaysRevoked = asFetch((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/signin/token") {
        persistentSignIns += 1;
        return Response.json({
          accessToken: `rejected-token-${persistentSignIns}`,
        });
      }
      if (pathname === "/v2/clouds/2/tables") {
        persistentTableReads += 1;
        return Response.json(
          { error: "unauthorized", error_description: "", code: 401 },
          { status: 401 }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const [firstRejected, secondRejected] = await runWithFetch(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* availabilityClient();
          const first = yield* client["ReservationAvailability.tables"]().pipe(
            Effect.result
          );
          const second = yield* client["ReservationAvailability.tables"]().pipe(
            Effect.result
          );
          return [first, second] as const;
        })
      ),
      alwaysRevoked
    );

    expect(firstRejected._tag).toBe("Failure");
    expect(secondRejected._tag).toBe("Failure");
    // First call invalidates renewed-token-1 (0 sign-ins); second call signs in
    // once and fails without looping.
    expect(persistentSignIns).toBe(1);
    expect(persistentTableReads).toBe(2);
  });

  test("many concurrent requests on an empty cache cause one sign-in", async () => {
    const releaseSignIn = Deferred.makeUnsafe<void>();
    let signIns = 0;
    let tableReads = 0;
    const seenAuthorizations: (string | null)[] = [];
    const fetchMock = asFetch(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/signin/token") {
        signIns += 1;
        await Effect.runPromise(Deferred.await(releaseSignIn));
        return Response.json({ accessToken: `concurrent-token-${signIns}` });
      }
      if (pathname === "/v2/clouds/2/tables") {
        tableReads += 1;
        seenAuthorizations.push(request.headers.get("authorization"));
        return Response.json({ data: [table] });
      }
      return new Response("Not found", { status: 404 });
    });

    const pending = runWithFetch(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* availabilityClient();
          return yield* Effect.all(
            Array.from({ length: 5 }, () =>
              client["ReservationAvailability.tables"]()
            ),
            { concurrency: "unbounded" }
          );
        })
      ),
      fetchMock
    );

    let results: readonly unknown[];
    try {
      await Bun.sleep(10);
      expect(signIns).toBe(1);
    } finally {
      Effect.runSync(Deferred.succeed(releaseSignIn, undefined));
      results = await pending;
    }

    expect(results).toHaveLength(5);
    expect(signIns).toBe(1);
    expect(tableReads).toBe(5);
    expect(seenAuthorizations).toEqual(
      Array(5).fill("Bearer concurrent-token-1")
    );
  });

  test("refreshes the cached token once after its 59-minute lifetime expires", async () => {
    let signIns = 0;
    const seenAuthorizations: (string | null)[] = [];
    const fetchMock = asFetch((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/signin/token") {
        signIns += 1;
        return Response.json({ accessToken: `refreshed-token-${signIns}` });
      }
      if (pathname === "/v2/clouds/2/tables") {
        seenAuthorizations.push(request.headers.get("authorization"));
        return Response.json({ data: [table] });
      }
      return new Response("Not found", { status: 404 });
    });

    await runWithFetch(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* availabilityClient();
          // Just before 59 minutes: still reuses concurrent-token-1.
          yield* TestClock.adjust("58 minutes");
          yield* client["ReservationAvailability.tables"]();
          // At 59 minutes: expires and refreshes once.
          yield* TestClock.adjust("1 minute");
          yield* client["ReservationAvailability.tables"]();
          // Subsequent call reuses refreshed-token-1.
          yield* client["ReservationAvailability.tables"]();
        })
      ),
      fetchMock
    );

    expect(signIns).toBe(1);
    expect(seenAuthorizations).toEqual([
      "Bearer concurrent-token-1",
      "Bearer refreshed-token-1",
      "Bearer refreshed-token-1",
    ]);
  });

  test("emits uncensored Cloud Logging dotypos_http_request events for normal and 429 answers without personal data", async () => {
    const cloudLog = capturedCloudLog();
    let tableCalls = 0;
    const fetchMock = asFetch((request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/v2/clouds/2/tables") {
        tableCalls += 1;
        if (tableCalls === 1) {
          return new Response("Too Many Requests", { status: 429 });
        }
        return Response.json({ data: [table] });
      }
      return new Response("Not found", { status: 404 });
    });

    await runWithFetch(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* availabilityClient();
          // Trigger one 429 that retries and succeeds; advance TestClock so the
          // retry backoff resolves immediately.
          const fiber = yield* Effect.forkChild(
            client["ReservationAvailability.tables"]().pipe(
              Effect.annotateLogs({
                email: personal.email,
                name: personal.name,
                token: personal.token,
              })
            )
          );
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(fiber);
        })
      ).pipe(Effect.provide(cloudLog.layer)),
      fetchMock
    );

    const cloudRecordSchema = Schema.fromJsonString(
      Schema.Struct({
        severity: Schema.String,
        event: Schema.String,
        annotations: Schema.optionalKey(
          Schema.Struct({
            dotyposMethod: Schema.optionalKey(Schema.String),
            dotyposEndpoint: Schema.optionalKey(Schema.String),
            dotyposOutcome: Schema.optionalKey(Schema.String),
            httpStatus: Schema.optionalKey(Schema.Number),
          })
        ),
      })
    );
    const requestRecords = cloudLog.lines
      .map((line) => Schema.decodeUnknownSync(cloudRecordSchema)(line))
      .filter((record) => record.event === "dotypos_http_request");

    expect(requestRecords).toHaveLength(2);
    expect(requestRecords[0]).toMatchObject({
      severity: "WARNING",
      event: "dotypos_http_request",
      annotations: {
        dotyposMethod: "GET",
        dotyposEndpoint: "tables",
        dotyposOutcome: "rate_limited",
        httpStatus: 429,
      },
    });
    expect(requestRecords[1]).toMatchObject({
      severity: "INFO",
      event: "dotypos_http_request",
      annotations: {
        dotyposMethod: "GET",
        dotyposEndpoint: "tables",
        dotyposOutcome: "ok",
        httpStatus: 200,
      },
    });
    expectNothingPersonal(cloudLog.lines);
  });
});
