import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  DotyposBranchIdSchema,
  DotyposClientIdSchema,
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposDiscountGroupIdSchema,
  DotyposEmployeeIdSchema,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
} from "@deskohub/dotypos";
import type { DiscountGroup } from "@deskohub/dotypos/generated";
import "@/shared/polyfills/temporal";
import { Effect, Exit, Layer, Logger, Schema, Tracer } from "effect";
import { HttpClient } from "effect/http";
import {
  hasPreviousPaidBooking,
  hasPriorConfirmedDotyposBooking,
} from "@/features/referrals/eligibility";
import { withInstantSleepsAroundFetch } from "@/shared/testing/workspace-test-clock.test-utils";
import type { DatasourceConfig } from "../config";
import { validE2ERuntimeEnvironment } from "../e2e-env.test-fixture";
import { workspaceE2ETimeouts } from "../timeouts";
import {
  cancelDotyposReservation,
  dotyposTimestampMatches,
  getDotyposLayer,
  readDotyposReservationStatus,
  selectE2EDotyposDiscountGroup,
  waitForCancelledDotyposReservationStatuses,
  waitForCancelledDotyposReservations,
  waitForDotyposCancellationConvergence,
} from "./dotypos";

const makeLocalDotyposConfig = (port: number | undefined): DatasourceConfig => {
  assert(port, "expected a local Dotypos server port");
  return {
    databaseUrl: "postgres://localhost/fake",
    databaseUrlUnpooled: "postgres://localhost/fake",
    dotypos: {
      apiTimeout: 1_000,
      apiUrl: `http://127.0.0.1:${port}`,
      branchId: DotyposBranchIdSchema.make("11111111"),
      clientId: DotyposClientIdSchema.make("e2e-client"),
      clientSecret: "e2e-client-secret",
      cloudId: DotyposCloudIdSchema.make("cloud-id"),
      employeeId: DotyposEmployeeIdSchema.make("22222222"),
      refreshToken: "e2e-refresh-token",
    },
    fixtureCapacityTarget: {
      baseUrl: validE2ERuntimeEnvironment.WORKSPACE_E2E_BASE_URL,
      githubRunAttempt: undefined,
      githubRunId: undefined,
      targetSha: undefined,
    },
    expectedCurrency: "CZK",
    nexiApiOrigin: "https://xpaysandbox.nexigroup.com",
    timeouts: workspaceE2ETimeouts,
  };
};

test("selects an active partial Dotypos discount deterministically", () => {
  const selected = selectE2EDotyposDiscountGroup([
    { id: "deleted", deleted: true, discountPercent: "5" },
    { id: "full", discountPercent: "100" },
    { id: "malformed", discountPercent: "10.005" },
    { id: "later", discountPercent: "12.5" },
    { id: "second", discountPercent: "7.5" },
    { id: "first", discountPercent: "7.5" },
    { id: "fractional", discountPercent: "0.07" },
  ] satisfies readonly DiscountGroup[]);

  expect(selected).toEqual({
    basisPoints: 7,
    id: DotyposDiscountGroupIdSchema.make("fractional"),
  });
});

test("rejects a near-total group that leaves too little for stacked discounts", () => {
  expect(() =>
    selectE2EDotyposDiscountGroup([
      { id: "near-total", discountPercent: "99.99" },
    ])
  ).toThrow(
    "the E2E Dotypos cloud must contain an active percentage discount group from 0.01% through 90%"
  );
});

test("reports how many cancelled reservations remained active by status", async () => {
  const revived = DotyposReservationIdSchema.make("revived-reservation");
  const converged = DotyposReservationIdSchema.make("converged-reservation");

  const reservation = (id: string, status: "CONFIRMED" | "NEW") =>
    Schema.decodeSync(DotyposReservationSchema)({
      id,
      _branchId: "branch",
      _cloudId: "cloud",
      startDate: "2099-01-01T10:00:00Z",
      endDate: "2099-01-01T12:00:00Z",
      seats: "1",
      status,
    });
  const error = await Effect.runPromise(
    waitForDotyposCancellationConvergence(
      Effect.succeed([
        reservation(revived, "CONFIRMED"),
        reservation("unrelated-reservation", "NEW"),
      ]),
      [revived, converged],
      { intervalMs: 1, timeoutMs: 20 }
    ).pipe(Effect.flip)
  );

  expect(error.message).toContain(
    "1 of 2 cancelled reservations still active (CONFIRMED: 1)"
  );
  expect(error.message).not.toContain(revived);
});

// A fake reader would only prove the polling wrapper, not which read model the
// cleanup adapter wires in. This adapter-level test executes
// waitForCancelledDotyposReservations against a recording Dotypos API server to
// prove the overlapping-interval read model is the one driving cleanup
// convergence. The reservation is already cancelled on the first read, so no
// poll interval elapses.

test("the cleanup adapter reads convergence from the overlapping-interval listing", async () => {
  const reservationId = DotyposReservationIdSchema.make("555000111");
  const interval = {
    startDate: new Date("2099-01-01T10:00:00.000Z"),
    endDate: new Date("2099-01-01T12:00:00.000Z"),
  };
  const cancelledReservation = {
    id: "555000111",
    _branchId: "11111111",
    _cloudId: "cloud-id",
    startDate: "2099-01-01T11:00:00.000Z",
    endDate: "2099-01-01T13:00:00.000Z",
    seats: "2",
    status: "CANCELLED",
  };
  const requestPaths: string[] = [];
  const listingFilters: Array<string | null> = [];

  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url);
      requestPaths.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/signin/token") {
        return Response.json({ accessToken: "access-token" });
      }
      if (url.pathname === "/clouds/cloud-id/reservations") {
        listingFilters.push(url.searchParams.get("filter"));
        return Response.json({ data: [cancelledReservation] });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  try {
    const config = makeLocalDotyposConfig(server.port);

    await Effect.runPromise(
      waitForCancelledDotyposReservations(config, [reservationId], interval)
    );

    // The broad reader is never used: every listing is scoped to the cleanup
    // interval (the filter syntax itself is the Dotypos service's contract),
    // and there are no per-reservation reads.
    expect(listingFilters.length).toBeGreaterThan(0);
    for (const filter of listingFilters) {
      expect(filter).toContain(String(interval.startDate.getTime()));
      expect(filter).toContain(String(interval.endDate.getTime()));
    }
    expect(
      requestPaths.every(
        (path) =>
          path === "POST /signin/token" ||
          path === "GET /clouds/cloud-id/reservations"
      )
    ).toBe(true);
  } finally {
    server.stop(true);
  }
});

// Drops the first connections before it answers, as Dotypos did in clean-ups.
const cancelAgainst = async (
  dropped: number,
  answer:
    | { readonly status: number }
    | "dropped"
    | {
        readonly appliedOnDrop: boolean;
        readonly dropDeletes: number;
      }
) => {
  const reservationId = "555000111";
  const requests: string[] = [];
  let remaining = dropped;
  let remainingDeleteDrops =
    typeof answer === "object" && "dropDeletes" in answer
      ? answer.dropDeletes
      : 0;
  let status: "CONFIRMED" | "CANCELLED" = "CONFIRMED";
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://dotypos.test").pathname;
    requests.push(`${request.method} ${path}`);
    if (remaining > 0) {
      remaining -= 1;
      request.socket.destroy();
      return;
    }
    const signIn = path === "/signin/token";
    if (!signIn && answer === "dropped") {
      request.socket.destroy();
      return;
    }
    if (
      request.method === "DELETE" &&
      typeof answer === "object" &&
      "dropDeletes" in answer &&
      remainingDeleteDrops > 0
    ) {
      remainingDeleteDrops -= 1;
      if (answer.appliedOnDrop) status = "CANCELLED";
      request.socket.destroy();
      return;
    }
    if (request.method === "DELETE") {
      const responseStatus =
        typeof answer === "object" && "status" in answer ? answer.status : 200;
      if (responseStatus >= 200 && responseStatus < 300) status = "CANCELLED";
      response.writeHead(responseStatus, {
        // Bun's fetch repeats a request itself when a reused connection drops.
        connection: "close",
        "content-type": "application/json",
      });
      response.end("{}");
      return;
    }
    if (
      request.method === "GET" &&
      path === `/clouds/cloud-id/reservations/${reservationId}`
    ) {
      response.writeHead(200, {
        connection: "close",
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify({
          id: reservationId,
          _branchId: "11111111",
          _cloudId: "cloud-id",
          startDate: "2099-01-01T10:00:00.000Z",
          endDate: "2099-01-01T12:00:00.000Z",
          seats: "1",
          status,
        })
      );
      return;
    }
    response.writeHead(200, {
      // Bun's fetch repeats a request itself when a reused connection drops.
      connection: "close",
      "content-type": "application/json",
    });
    response.end(signIn ? '{"accessToken":"access-token"}' : "{}");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const exit = await Effect.runPromiseExit(
      cancelDotyposReservation(
        makeLocalDotyposConfig(address.port),
        DotyposReservationIdSchema.make(reservationId)
      ).pipe(withInstantSleepsAroundFetch)
    );
    return { requests, succeeded: Exit.isSuccess(exit) };
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

test("a clean-up tries again when Dotypos drops the connection", async () => {
  const { requests, succeeded } = await cancelAgainst(2, { status: 200 });

  expect(succeeded).toBe(true);
  expect(requests.slice(0, 3)).toEqual(Array(3).fill("POST /signin/token"));
  expect(requests).toHaveLength(4);
});

test("a clean-up gives up on a Dotypos that stays away or refuses", async () => {
  const away = await cancelAgainst(100, { status: 200 });
  expect(away.succeeded).toBe(false);
  expect(away.requests).toHaveLength(4);

  const refused = await cancelAgainst(0, { status: 400 });
  expect(refused.succeeded).toBe(false);
  expect(refused.requests).toHaveLength(2);
});

test("a clean-up settles a dropped DELETE that already cancelled the reservation", async () => {
  const result = await cancelAgainst(0, {
    appliedOnDrop: true,
    dropDeletes: 1,
  });

  expect(result.succeeded).toBe(true);
  expect(
    result.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(1);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(1);
});

test("a clean-up retries a dropped DELETE when the reservation is still active", async () => {
  const result = await cancelAgainst(0, {
    appliedOnDrop: false,
    dropDeletes: 1,
  });

  expect(result.succeeded).toBe(true);
  expect(
    result.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(2);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(1);
});

test("a clean-up stops after the attempt limit when dropped DELETEs never apply", async () => {
  const result = await cancelAgainst(0, {
    appliedOnDrop: false,
    dropDeletes: 100,
  });

  expect(result.succeeded).toBe(false);
  expect(
    result.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(4);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(4);
});

test("a clean-up doesn't repeat a cancellation when the status check cannot confirm it", async () => {
  const uncertain = await cancelAgainst(0, "dropped");

  expect(uncertain.succeeded).toBe(false);
  expect(
    uncertain.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(1);
});

test("the reservation-transition fixture does not leave unknown confirmed referral history", async () => {
  const customerId = DotyposCustomerIdSchema.make("synthetic-customer");
  const firstId = DotyposReservationIdSchema.make("transition-first");
  const secondId = DotyposReservationIdSchema.make("transition-second");
  const reservationIds = [firstId, secondId] as const;
  const interval = {
    endDate: new Date("2099-05-01T12:00:00.000Z"),
    startDate: new Date("2099-05-01T08:00:00.000Z"),
  };
  const statuses = new Map<string, "CONFIRMED" | "CANCELLED">([
    [firstId, "CONFIRMED"],
    [secondId, "CONFIRMED"],
  ]);
  const reservation = (id: string, status: "CONFIRMED" | "CANCELLED") => ({
    id,
    _branchId: "11111111",
    _cloudId: "cloud-id",
    _customerId: customerId,
    _tableId: "22222222",
    startDate: "2099-05-01T10:00:00.000Z",
    endDate: "2099-05-01T12:00:00.000Z",
    seats: "1",
    status,
  });
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/signin/token") {
        return Response.json({ accessToken: "access-token" });
      }
      if (url.pathname === "/clouds/cloud-id/reservations") {
        const active = [...statuses].flatMap(([id, status]) =>
          status === "CANCELLED" ? [] : [reservation(id, status)]
        );
        return Response.json({ data: active });
      }
      const reservationId = url.pathname.split("/").at(-1);
      const status = reservationId ? statuses.get(reservationId) : undefined;
      if (request.method === "DELETE" && reservationId && status) {
        statuses.set(reservationId, "CANCELLED");
        return new Response(null, { status: 200 });
      }
      if (request.method === "GET" && reservationId && status) {
        return Response.json(reservation(reservationId, status));
      }
      return new Response("Not found", { status: 404 });
    },
  });

  try {
    const config = makeLocalDotyposConfig(server.port);

    // The existing account transition cancels only its second reservation.
    await Effect.runPromise(cancelDotyposReservation(config, secondId));
    await Effect.runPromise(
      waitForCancelledDotyposReservations(config, [secondId], interval)
    );
    const currentStatuses = await Effect.runPromise(
      Effect.forEach(reservationIds, (id) =>
        readDotyposReservationStatus(config, id)
      )
    );
    expect(currentStatuses).toEqual(["CONFIRMED", "CANCELLED"]);
    const currentEvidence = currentStatuses.map((dotyposStatus) => ({
      cancelled: dotyposStatus === "CANCELLED",
      dotyposCustomerId: customerId,
      dotyposStatus,
      endsAt: Temporal.Instant.from("2099-05-01T12:00:00Z"),
      localPaymentState: null,
    }));
    expect(
      hasPreviousPaidBooking({
        hasLocalPaidBooking: false,
        hasPriorConfirmedDotyposBooking:
          hasPriorConfirmedDotyposBooking(currentEvidence),
      })
    ).toBe(true);

    // The repaired account lane cancels its remaining owned booking before
    // the referral case, waits for overlap-list inactivity, then verifies the
    // exact status of every journaled reservation.
    await Effect.runPromise(cancelDotyposReservation(config, firstId));
    await Effect.runPromise(
      waitForCancelledDotyposReservations(config, reservationIds, interval)
    );
    const cancelledStatuses = await Effect.runPromise(
      waitForCancelledDotyposReservationStatuses(config, reservationIds)
    );
    expect(cancelledStatuses).toEqual(["CANCELLED", "CANCELLED"]);
    const cancelledEvidence = cancelledStatuses.map((dotyposStatus) => ({
      cancelled: dotyposStatus === "CANCELLED",
      dotyposCustomerId: customerId,
      dotyposStatus,
      endsAt: Temporal.Instant.from("2099-05-01T12:00:00Z"),
      localPaymentState: null,
    }));

    expect(
      hasPreviousPaidBooking({
        hasLocalPaidBooking: false,
        hasPriorConfirmedDotyposBooking:
          hasPriorConfirmedDotyposBooking(cancelledEvidence),
      })
    ).toBe(false);
  } finally {
    server.stop(true);
  }
}, 20_000);

test("Dotypos service logs and request spans stay out of E2E output", async () => {
  const reservationId = DotyposReservationIdSchema.make("987654321012345678");
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/signin/token") {
        return Response.json({ accessToken: "access-token" });
      }
      if (request.method === "DELETE") {
        return new Response(null, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  try {
    const config = makeLocalDotyposConfig(server.port);
    const cancel = Effect.gen(function* () {
      const dotypos = yield* DotyposService;
      yield* dotypos.cancelReservation(reservationId);
    });
    const captureOutput = async (
      run: (captureLogs: Layer.Layer<never>) => Effect.Effect<void, unknown>
    ) => {
      const logLines: string[] = [];
      const spanValues: string[] = [];
      const captureLogger = Logger.make((options) => {
        logLines.push(Logger.formatLogFmt.log(options));
      });
      const tracer = Tracer.make({
        span: (options): Tracer.Span => ({
          _tag: "Span",
          name: options.name,
          spanId: "test-span-id",
          traceId: "test-trace-id",
          parent: options.parent,
          annotations: options.annotations,
          attributes: new Map<string, unknown>(),
          links: options.links,
          sampled: true,
          kind: options.kind,
          status: { _tag: "Started", startTime: 0n },
          end: () => {},
          attribute: (_key, value) => {
            spanValues.push(String(value));
          },
          event: (name, _startTime, attributes) => {
            spanValues.push(name, JSON.stringify(attributes ?? {}));
          },
          addLinks: () => {},
        }),
      });
      await Effect.runPromise(
        run(Logger.layer([captureLogger])).pipe(
          Effect.provide(Layer.succeed(Tracer.Tracer, tracer))
        )
      );
      return { logLines, spanValues };
    };
    const carriesReservationId = (values: readonly string[]) =>
      values.some((value) => value.includes(reservationId));

    // Control: the service's own logs and request spans carry the ID.
    const serviceOutput = await captureOutput((captureLogs) =>
      cancel.pipe(
        Effect.provide(captureLogs),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => false),
        Effect.provide(getDotyposLayer(config))
      )
    );
    expect(carriesReservationId(serviceOutput.logLines)).toBe(true);
    expect(carriesReservationId(serviceOutput.spanValues)).toBe(true);

    // The runner layer replaces the capture logger and disables request spans.
    const runnerOutput = await captureOutput((captureLogs) =>
      cancel.pipe(
        Effect.provide(Layer.merge(captureLogs, getDotyposLayer(config)))
      )
    );
    expect(runnerOutput.logLines).toEqual([]);
    expect(carriesReservationId(runnerOutput.spanValues)).toBe(false);
  } finally {
    server.stop(true);
  }
});

test("matches ISO Dotypos timestamps to the selected meeting-room instant", () => {
  expect(
    dotyposTimestampMatches("2099-09-01T08:00:00.000Z", "2099-09-01T08:00:00Z")
  ).toBe(true);
  expect(
    dotyposTimestampMatches("2099-09-01T09:00:00.000Z", "2099-09-01T08:00:00Z")
  ).toBe(false);
});

test("matches epoch-millisecond Dotypos timestamps", () => {
  const expected = "2099-09-01T08:00:00Z";

  expect(
    dotyposTimestampMatches(String(new Date(expected).getTime()), expected)
  ).toBe(true);
});
