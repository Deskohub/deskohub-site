import { expect, mock, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarRuntimeConfig } from "@deskohub/google-calendar/config";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  layerCallerContextClient,
  ReservationAvailabilityRpcs,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Duration, Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";

// The provider modules capture layers on import. Isolate the fetch probe so
// imports by other tests cannot supply a real provider client.
if (process.env.WORKSPACE_CHECKOUT_CALENDAR_PROBE !== "1") {
  test("browsing shares closures while checkout reads Calendar with its own budget", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { WORKSPACE_CHECKOUT_CALENDAR_PROBE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, output + errors).toBe(0);
  });
} else {
  const calendar = await import("@deskohub/google-calendar");
  const listWithTimeout = mock((_timeout: Duration.Input | undefined) =>
    Effect.succeed([])
  );
  mock.module("@deskohub/google-calendar", () => ({
    ...calendar,
    GoogleCalendarService: class extends calendar.GoogleCalendarService {
      static override Default = Layer.effect(
        calendar.GoogleCalendarService,
        Effect.map(GoogleCalendarRuntimeConfig, ({ requestTimeout }) => ({
          listEvents: () => listWithTimeout(requestTimeout),
          watchEvents: () =>
            Effect.die("Watch registration is outside checkout"),
        }))
      );
    },
  }));

  mock.module("../../shared/container-dotypos", () => ({
    ContainerDotypos: Layer.mock(DotyposService, {
      getTables: () => Effect.succeed([]),
      listActiveReservationsOverlapping: () => Effect.succeed([]),
    }),
  }));
  const { AvailabilityClaims } = await import("./backend/availability-claims");
  AvailabilityClaims.Default = Layer.mock(AvailabilityClaims, {
    selectLocalTableCapacity: () => Effect.succeed([]),
    selectPendingPassDayCapacity: () => Effect.succeed([]),
    selectExpiredHoldDotyposReservationIds: () => Effect.succeed([]),
    selectTeamTableDotyposReservationIds: () => Effect.succeed([]),
  });
  const {
    checkoutReservationAvailabilityRuntime,
    ReservationAvailabilityRpcHandlers,
  } = await import("./availability-rpc-handlers");
  const { CallerContextLive } = await import("../../workspace-rpc-handlers");
  const { ContainerAvailabilityInventory } = await import(
    "../../shared/container-availability-inventory"
  );
  const { AdvisoryAvailabilityInventory } = await import(
    "./backend/availability-inventory"
  );
  const { GoogleCalendarWorkspaceLimitationsService } = await import(
    "./backend/google-calendar-workspace-limitations.service"
  );
  const { WorkspaceAvailabilityService } = await import(
    "./backend/workspace-availability.service"
  );

  const database = Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ).pipe(
    Layer.provide(
      databasePostgresLayer({
        connectionString: `postgresql://postgres${String.fromCharCode(64)}127.0.0.1:9/checkout_probe`,
        maxConnections: 1,
      })
    )
  );

  test("public RPCs and the customer API share closures while snapshot refresh and checkout stay live", async () => {
    const preview = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
        GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
        GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
        GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
      })
    );
    const date = plainDateStringSchema.make("2099-07-01");
    const range = { from: date, to: date };
    const rpc = RpcTest.makeClient(ReservationAvailabilityRpcs, {
      flatten: true,
    });
    const handlers = Layer.mergeAll(
      ReservationAvailabilityRpcHandlers,
      CallerContextLive,
      layerCallerContextClient({
        correlationId: crypto.randomUUID(),
        locale: "cs-CZ",
        clientAddress: Option.none(),
        userAgent: Option.none(),
      })
    ).pipe(Layer.provideMerge(Layer.merge(preview, database)));
    const browse = rpc.pipe(
      Effect.flatMap((client) =>
        client("ReservationAvailability.query", {
          coworkPasses: false,
          teamTable: false,
          query: { kind: "cowork", ...range, date, entryTier: "open-space" },
        })
      ),
      Effect.scoped,
      Effect.provide(handlers)
    );
    await Effect.runPromise(browse);
    await Effect.runPromise(browse);
    const readClosures = Effect.flatMap(
      AdvisoryAvailabilityInventory,
      (inventory) => inventory.listLimitations(range)
    );
    const customer = (config: typeof preview) =>
      readClosures.pipe(
        Effect.provide(Layer.merge(ContainerAvailabilityInventory, config))
      );
    expect(await Effect.runPromise(customer(preview))).toEqual([]);
    const missing = ConfigProvider.layer(ConfigProvider.fromEnvRecord({}));
    expect(
      await Effect.runPromise(Effect.flip(customer(missing)))
    ).toMatchObject({
      _tag: "SharedSnapshotLoadFailure",
    });
    expect(listWithTimeout.mock.calls).toEqual([[Duration.seconds(5)]]);

    await Effect.runPromise(
      rpc.pipe(
        Effect.flatMap((client) =>
          client("ReservationAvailability.calendarLimitations", range)
        ),
        Effect.scoped,
        Effect.provide(handlers)
      )
    );
    const checkout = checkoutReservationAvailabilityRuntime({
      coworkPasses: false,
      teamTable: false,
    }).pipe(Layer.provide(Layer.merge(preview, database)));
    await Effect.runPromise(
      Effect.gen(function* () {
        const calendar = yield* GoogleCalendarWorkspaceLimitationsService;
        expect(yield* calendar.listLimitations(range)).toEqual([]);
        const availability = yield* WorkspaceAvailabilityService;
        const failure = yield* Effect.flip(
          availability.ensureAvailable({
            kind: "cowork",
            date,
            entryTier: "open-space",
          })
        );
        // The probe provides an empty inventory.
        expect(failure._tag).toBe("WorkspaceTableUnavailableError");
      }).pipe(Effect.provide(checkout))
    );
    expect(listWithTimeout.mock.calls).toEqual([
      [Duration.seconds(5)],
      [Duration.seconds(5)],
      [Duration.seconds(15)],
      [Duration.seconds(15)],
    ]);
  });
}
