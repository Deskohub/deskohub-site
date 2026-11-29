import { expect, mock, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarRuntimeConfig } from "@deskohub/google-calendar/config";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { ConfigProvider, Duration, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";

// The provider modules capture layers on import. Isolate the fetch probe so
// imports by other tests cannot supply a real provider client.
if (process.env.WORKSPACE_CHECKOUT_CALENDAR_PROBE !== "1") {
  test("checkout hold availability uses the preview Calendar budget", async () => {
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
    ContainerDotypos: Layer.mock(DotyposService, {}),
  }));
  const { checkoutReservationAvailabilityRuntime } = await import(
    "./availability-rpc-handlers"
  );
  const { GoogleCalendarWorkspaceLimitationsService } = await import(
    "./backend/google-calendar-workspace-limitations.service"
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

  test("checkout hold availability gives preview Calendar attempts fifteen seconds", async () => {
    const preview = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
        GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
        GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
        GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
      })
    );
    const limitations = await Effect.runPromise(
      GoogleCalendarWorkspaceLimitationsService.pipe(
        Effect.flatMap((service) =>
          service.listLimitations({
            from: plainDateStringSchema.make("2099-07-01"),
            to: plainDateStringSchema.make("2099-07-01"),
          })
        ),
        Effect.provide(
          checkoutReservationAvailabilityRuntime({
            coworkPasses: false,
            teamTable: false,
          }).pipe(Layer.provide(Layer.merge(preview, database)))
        )
      )
    );
    expect(limitations).toEqual([]);
    expect(listWithTimeout).toHaveBeenCalledWith(Duration.seconds(15));
  });
}
