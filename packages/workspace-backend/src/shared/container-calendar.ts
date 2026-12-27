import { GoogleCalendarService } from "@deskohub/google-calendar";
import { GoogleCalendarRuntimeConfig } from "@deskohub/google-calendar/config";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Config, Duration, Effect, Layer, Redacted, Schema } from "effect";
import {
  CalendarResourceConfig,
  CalendarResourceConfigSchema,
} from "./calendar-resource-config";

import { getGoogleCalendarRequestTimeout } from "./google-calendar-request-timeout";
import { withPreviewExternalProvider } from "./preview-external-providers";

const calendarRuntime = (stageAware: boolean) =>
  Layer.effect(
    GoogleCalendarRuntimeConfig,
    Effect.gen(function* () {
      const serviceAccountEmail = yield* Config.String(
        "GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL"
      );
      const privateKey = yield* Config.Redacted("GOOGLE_CALENDAR_PRIVATE_KEY");
      const deploymentStage = yield* Config.String(
        "WORKSPACE_DEPLOYMENT_STAGE"
      ).pipe(Config.withDefault(""));
      return {
        serviceAccountEmail,
        privateKey: Redacted.value(privateKey),
        timeZone: workspaceSiteConstants.location.timeZone,
        requestTimeout: stageAware
          ? getGoogleCalendarRequestTimeout(deploymentStage)
          : Duration.seconds(5),
      };
    })
  );

const ordinaryCalendarResources = Layer.effect(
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

export const ContainerCalendarResources = withPreviewExternalProvider(
  "calendarResources",
  ordinaryCalendarResources
);

const ordinaryGoogleCalendar = GoogleCalendarService.Default.pipe(
  Layer.provide(calendarRuntime(false))
);

export const ContainerGoogleCalendar = withPreviewExternalProvider(
  "calendar",
  ordinaryGoogleCalendar
);

export const checkoutCalendarRuntime = calendarRuntime(true);

const ordinaryCheckoutGoogleCalendar = GoogleCalendarService.Default.pipe(
  Layer.provide(checkoutCalendarRuntime)
);

export const ContainerCheckoutGoogleCalendar = withPreviewExternalProvider(
  "calendar",
  ordinaryCheckoutGoogleCalendar
);
