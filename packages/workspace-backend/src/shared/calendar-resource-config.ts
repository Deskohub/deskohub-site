import { GoogleCalendarIdSchema } from "@deskohub/google-calendar";
import { Context, Schema } from "effect";

export const workspaceLimitationsCalendarIdSchema = GoogleCalendarIdSchema.pipe(
  Schema.brand("WorkspaceLimitationsCalendarId")
).annotate({
  identifier: "WorkspaceLimitationsCalendarId",
  description:
    "Google Calendar identifier for workspace availability limitations.",
});
export type WorkspaceLimitationsCalendarId =
  typeof workspaceLimitationsCalendarIdSchema.Type;

export const salesCalendarIdSchema = GoogleCalendarIdSchema.pipe(
  Schema.brand("SalesCalendarId")
).annotate({
  identifier: "SalesCalendarId",
  description: "Google Calendar identifier for calendar-driven sales.",
});
export type SalesCalendarId = typeof salesCalendarIdSchema.Type;

export const CalendarResourceConfigSchema = Schema.Struct({
  workspaceLimitationsCalendarId: workspaceLimitationsCalendarIdSchema,
  salesCalendarId: salesCalendarIdSchema,
});

export type ICalendarResourceConfig = typeof CalendarResourceConfigSchema.Type;

export class CalendarResourceConfig extends Context.Service<
  CalendarResourceConfig,
  ICalendarResourceConfig
>()("@deskohub-workspace/config/CalendarResourceConfig") {}
