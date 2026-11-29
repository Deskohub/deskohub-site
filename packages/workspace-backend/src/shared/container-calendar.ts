import { GoogleCalendarService } from "@deskohub/google-calendar";
import { GoogleCalendarRuntimeConfig } from "@deskohub/google-calendar/config";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Config, Duration, Effect, Layer, Redacted, Schema } from "effect";
import {
  CalendarResourceConfig,
  CalendarResourceConfigSchema,
} from "./calendar-resource-config";

const calendarRuntime = Layer.effect(
  GoogleCalendarRuntimeConfig,
  Effect.gen(function* () {
    const serviceAccountEmail = yield* Config.String(
      "GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL"
    );
    const privateKey = yield* Config.Redacted("GOOGLE_CALENDAR_PRIVATE_KEY");
    return {
      serviceAccountEmail,
      privateKey: Redacted.value(privateKey),
      timeZone: workspaceSiteConstants.location.timeZone,
      requestTimeout: Duration.seconds(5),
    };
  })
);

export const ContainerCalendarResources = Layer.effect(
  CalendarResourceConfig,
  Effect.gen(function* () {
    const workspaceLimitationsCalendarId = yield* Config.String(
      "GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID"
    );
    const salesCalendarId = yield* Config.String("GOOGLE_CALENDAR_SALES_ID");
    return yield* Schema.decodeEffect(CalendarResourceConfigSchema)({
      workspaceLimitationsCalendarId,
      salesCalendarId,
    });
  })
);

export const ContainerGoogleCalendar = GoogleCalendarService.Default.pipe(
  Layer.provide(calendarRuntime)
);
