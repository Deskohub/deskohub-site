import { GoogleCalendarService } from "@deskohub/google-calendar";
import {
  GoogleCalendarRuntimeConfig,
  type IGoogleCalendarRuntimeConfig,
} from "@deskohub/google-calendar/config";
import {
  CalendarResourceConfig,
  CalendarResourceConfigSchema,
} from "@deskohub/workspace-backend/shared/calendar-resource-config";
import { Duration, Layer, Schema } from "effect";
import { env } from "@/env";
import {
  byStage,
  type DeploymentEnvironment,
} from "@/shared/deployment/deployment-stage";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";

export {
  CalendarResourceConfig,
  type SalesCalendarId,
  salesCalendarIdSchema,
  type WorkspaceLimitationsCalendarId,
  workspaceLimitationsCalendarIdSchema,
} from "@deskohub/workspace-backend/shared/calendar-resource-config";

export const CalendarResourceConfigLive = Layer.effect(
  CalendarResourceConfig,
  Schema.decodeUnknownEffect(CalendarResourceConfigSchema)({
    workspaceLimitationsCalendarId:
      env.GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID,
    salesCalendarId: env.GOOGLE_CALENDAR_SALES_ID,
  })
);

/**
 * One Google Calendar request attempt. A timed-out attempt is retried once,
 * so a single stalled request does not fail the load.
 */
export const getGoogleCalendarRequestTimeout = (
  deploymentEnvironment: DeploymentEnvironment
) =>
  byStage(deploymentEnvironment, {
    production: Duration.seconds(5),
    otherwise: Duration.seconds(15),
  });

export const WorkspaceGoogleCalendarLayer = GoogleCalendarService.Default.pipe(
  Layer.provide(
    Layer.succeed(GoogleCalendarRuntimeConfig, {
      serviceAccountEmail: env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL,
      privateKey: env.GOOGLE_CALENDAR_PRIVATE_KEY,
      timeZone: workspaceSiteConstants.location.timeZone,
      requestTimeout: getGoogleCalendarRequestTimeout(env.VERCEL_ENV),
    } satisfies IGoogleCalendarRuntimeConfig)
  )
);
