import { GoogleCalendarService } from "@deskohub/google-calendar";
import {
  GoogleCalendarRuntimeConfig,
  type IGoogleCalendarRuntimeConfig,
} from "@deskohub/google-calendar/config";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Effect, Layer, Schema } from "effect";
import {
  CalendarResourceConfig,
  CalendarResourceConfigSchema,
} from "../../calendar-resource-config";
import { deploymentStageConfig } from "../../deployment/deployment-stage.config";
import { readEnvSchema } from "../../env/env-schema-config";
import { googleCalendarEnvSchema } from "../../env/workspace-env.schema";
import { getGoogleCalendarRequestTimeout } from "../../google-calendar-request-timeout";

const googleCalendarEnv = readEnvSchema(googleCalendarEnvSchema);

export const CalendarResourceConfigLive = Layer.effect(
  CalendarResourceConfig,
  Effect.flatMap(googleCalendarEnv, (env) =>
    Schema.decodeUnknownEffect(CalendarResourceConfigSchema)({
      workspaceLimitationsCalendarId:
        env.GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID,
      salesCalendarId: env.GOOGLE_CALENDAR_SALES_ID,
    })
  )
);

export const WorkspaceGoogleCalendarLayer = GoogleCalendarService.Default.pipe(
  Layer.provide(
    Layer.effect(
      GoogleCalendarRuntimeConfig,
      Effect.gen(function* () {
        const env = yield* googleCalendarEnv;
        const stage = yield* deploymentStageConfig;
        return {
          serviceAccountEmail: env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL,
          privateKey: env.GOOGLE_CALENDAR_PRIVATE_KEY,
          timeZone: workspaceSiteConstants.location.timeZone,
          requestTimeout: getGoogleCalendarRequestTimeout(stage),
        } satisfies IGoogleCalendarRuntimeConfig;
      }).pipe(Effect.orDie)
    )
  )
);
