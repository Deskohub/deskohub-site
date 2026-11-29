import { expect, test } from "bun:test";
import { GoogleCalendarRuntimeConfig } from "@deskohub/google-calendar/config";
import { ConfigProvider, Duration, Effect, Layer } from "effect";
import { checkoutCalendarRuntime } from "./container-calendar";

test.each([
  { stage: "production", seconds: 5 },
  { stage: "preview", seconds: 15 },
  { stage: "development", seconds: 15 },
])(
  "gives checkout Calendar requests the $stage budget",
  async ({ stage, seconds }) => {
    const config = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        WORKSPACE_DEPLOYMENT_STAGE: stage,
        GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
        GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
      })
    );
    const { requestTimeout } = await Effect.runPromise(
      GoogleCalendarRuntimeConfig.pipe(
        Effect.provide(checkoutCalendarRuntime.pipe(Layer.provide(config)))
      )
    );
    expect(requestTimeout).toEqual(Duration.seconds(seconds));
  }
);
