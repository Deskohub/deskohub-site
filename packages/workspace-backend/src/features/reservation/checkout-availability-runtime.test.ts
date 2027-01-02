import { expect, mock, test } from "bun:test";
import { DotyposService, DotyposTableSchema } from "@deskohub/dotypos";
import { GoogleCalendarRuntimeConfig } from "@deskohub/google-calendar/config";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  layerCallerContextClient,
  ReservationAvailabilityRpcs,
} from "@deskohub/workspace-rpc";
import {
  ConfigProvider,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";

// The provider modules capture layers on import. Isolate the fetch probe so
// imports by other tests cannot supply a real provider client.
// The booking services take seconds to import on a busy machine.
if (process.env.WORKSPACE_CHECKOUT_CALENDAR_PROBE !== "1") {
  test("browsing shares closures while checkout reads Calendar with its own budget", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--timeout", "60000", import.meta.path],
      {
        env: { WORKSPACE_CHECKOUT_CALENDAR_PROBE: "1" },
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const [exitCode, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, output + errors).toBe(0);
  }, 60_000);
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

  let officeSeats = 0;
  mock.module("../../shared/container-dotypos", () => ({
    ContainerDotypos: Layer.mock(DotyposService, {
      getTables: () =>
        Effect.sync(() =>
          officeSeats === 0
            ? []
            : [
                Schema.decodeSync(DotyposTableSchema)({
                  id: "office",
                  _cloudId: "cloud",
                  display: true,
                  enabled: true,
                  name: "Office",
                  seats: String(officeSeats),
                  tags: ["reservation:office"],
                }),
              ]
        ),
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

  const databaseUrl = `postgresql://postgres${String.fromCharCode(64)}127.0.0.1:9/checkout_probe`;
  const database = Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ).pipe(
    Layer.provide(
      databasePostgresLayer({
        connectionString: databaseUrl,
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

  test("offerings, quotes and bookings take the office's new seats while browsing still shares the old table list", async () => {
    const { CustomerBookingCatalogLayers, CustomerBookingCheckoutLayers } =
      await import("../customer-api/customer-booking-request-layers");
    const { CustomerBookingContainerLayers, CustomerBookingContainerServices } =
      await import("../customer-api/customer-booking-container-layers");
    const { ReviewAccounts } = await import(
      "../review-accounts/backend/review-accounts.repository"
    );
    const { WorkspaceDatabaseAdvisoryLock } = await import(
      "../../db/postgres-advisory-lock"
    );
    const { QueuePublisher } = await import(
      "../../shared/backend/queue/queue-publisher"
    );
    const { CustomerAuthentication } = await import(
      "../account/backend/customer-authentication.service"
    );
    const { OfficeReleaseGate } = await import(
      "../office/backend/office-release-gate"
    );
    const { OvernightStayReleaseGate } = await import(
      "./backend/overnight-stay-release-gate"
    );
    const { TeamTableReleaseGate } = await import(
      "../team-table/backend/team-table-release-gate"
    );
    const { resolveBookingQuoteSelection } = await import(
      "./backend/booking-selection"
    );
    const { loadAdvisoryOfficeSeatCapacity } = await import(
      "../office/backend/office-advisory-seat-capacity"
    );
    const gates = Layer.mergeAll(
      OfficeReleaseGate.fromDecision(true),
      OvernightStayReleaseGate.fromDecision(false),
      TeamTableReleaseGate.fromDecision(false)
    );
    const config = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
        GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
        GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "capacity-limitations",
        DATABASE_URL: databaseUrl,
        CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
        GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
      })
    );
    const officeForFour = resolveBookingQuoteSelection({
      selection: {
        family: "office",
        date: plainDateStringSchema.make("2099-07-31"),
        seats: 4,
      },
      locale: "en-US",
      now: Temporal.Instant.from("2099-07-30T13:20:00Z"),
    }).pipe(Effect.provide(gates));
    const host = Layer.mergeAll(
      config,
      database,
      Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
      Layer.mock(ReviewAccounts, {}),
      Layer.mock(QueuePublisher, {}),
      Layer.succeed(CustomerAuthentication, {
        currentUser: Effect.succeed(null),
      })
    );
    const browse = Effect.flatMap(
      AdvisoryAvailabilityInventory,
      (inventory) => inventory.tables
    );

    officeSeats = 2;
    await Effect.runPromise(
      Effect.gen(function* () {
        const catalog = yield* CustomerBookingCatalogLayers;
        const checkout = yield* CustomerBookingCheckoutLayers;
        const browseTables = browse.pipe(
          Effect.provide(ContainerAvailabilityInventory)
        );
        expect(yield* browseTables).toMatchObject([{ seats: "2" }]);
        officeSeats = 4;
        expect(yield* browseTables).toMatchObject([{ seats: "2" }]);

        // The app refuses more seats than the offerings list.
        expect(
          yield* loadAdvisoryOfficeSeatCapacity.pipe(
            Effect.provide(catalog.inventory)
          )
        ).toBe(4);
        const appQuote = officeForFour.pipe(Effect.provide(catalog.inventory));

        const appCheckout = officeForFour.pipe(
          Effect.provide(checkout.inventory)
        );
        const assistantBooking = officeForFour.pipe(
          Effect.provide(CustomerBookingContainerServices)
        );
        for (const booking of [appQuote, appCheckout, assistantBooking]) {
          expect((yield* booking).reservation).toMatchObject({
            kind: "office",
            seats: 4,
          });
        }
      }).pipe(
        Effect.provide(
          CustomerBookingContainerLayers.pipe(Layer.provideMerge(host))
        )
      )
    );
  });
}
