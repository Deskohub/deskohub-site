import { expect, test } from "bun:test";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { ConfigProvider, Effect, Exit, Option, Schema } from "effect";
import {
  CalendarResourceConfig,
  CalendarResourceConfigSchema,
} from "../../calendar-resource-config";
import {
  CalendarResourceConfigLive,
  WorkspaceGoogleCalendarLayer,
} from "./google-calendar.config";

const calendarEnvironment = {
  GOOGLE_CALENDAR_PRIVATE_KEY: "private-key",
  GOOGLE_CALENDAR_SALES_ID: "sales-calendar",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "service-account",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "limitations-calendar",
  VERCEL_ENV: "preview",
};

const withEnvironment = (env: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env })
  );

const readCalendarResources = (env: Record<string, string>) =>
  Effect.runPromiseExit(
    Effect.service(CalendarResourceConfig).pipe(
      Effect.provide(CalendarResourceConfigLive),
      withEnvironment(env)
    )
  );

test("the calendar resources come from the configured calendar IDs", async () => {
  const exit = await readCalendarResources(calendarEnvironment);

  expect(Option.getOrUndefined(Exit.getSuccess(exit))).toEqual(
    Schema.decodeUnknownSync(CalendarResourceConfigSchema)({
      workspaceLimitationsCalendarId: "limitations-calendar",
      salesCalendarId: "sales-calendar",
    })
  );
});

test("an empty calendar ID fails the calendar resources", async () => {
  const exit = await readCalendarResources({
    ...calendarEnvironment,
    GOOGLE_CALENDAR_SALES_ID: "",
  });

  expect(Exit.isFailure(exit)).toBe(true);
});

test("the Google Calendar client needs a service account key", async () => {
  const { GOOGLE_CALENDAR_PRIVATE_KEY: _, ...withoutKey } = calendarEnvironment;
  const build = (env: Record<string, string>) =>
    Effect.runPromiseExit(
      Effect.service(GoogleCalendarService).pipe(
        Effect.provide(WorkspaceGoogleCalendarLayer),
        withEnvironment(env)
      )
    );

  expect(Exit.isSuccess(await build(calendarEnvironment))).toBe(true);
  expect(Exit.isFailure(await build(withoutKey))).toBe(true);
});
