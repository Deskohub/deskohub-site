import {
  DotyposCloudIdSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { Effect, Layer } from "effect";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "./calendar-resource-config";

export const makePreviewHarness = (label: string) => {
  const builds = { dotypos: 0, calendarResources: 0, calendar: 0 };
  const releases = { dotypos: 0, calendarResources: 0, calendar: 0 };
  const calendarQueries: string[] = [];
  const inMemory = makeInMemoryDotypos({
    tables: [
      {
        id: DotyposTableIdSchema.make(`table-${label}`),
        _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
        name: `Table ${label}`,
        seats: "4",
      },
    ],
  });

  const dotypos = Layer.effect(
    DotyposService,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds.dotypos++;
        return inMemory.service;
      }),
      () =>
        Effect.sync(() => {
          releases.dotypos++;
        })
    )
  );

  const calendarResources = Layer.effect(
    CalendarResourceConfig,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds.calendarResources++;
        return {
          workspaceLimitationsCalendarId:
            workspaceLimitationsCalendarIdSchema.make(`${label}-limitations`),
          salesCalendarId: salesCalendarIdSchema.make(`${label}-sales`),
        };
      }),
      () =>
        Effect.sync(() => {
          releases.calendarResources++;
        })
    )
  );

  const calendar = Layer.effect(
    GoogleCalendarService,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds.calendar++;
        return {
          listEvents: ({ calendarId }) =>
            Effect.sync(() => {
              calendarQueries.push(`${label}:${calendarId}`);
              return [];
            }),
          watchEvents: () => Effect.die("watchEvents is unused in test"),
        };
      }),
      () =>
        Effect.sync(() => {
          releases.calendar++;
        })
    )
  );

  return {
    inMemory,
    dotypos,
    calendarResources,
    calendar,
    builds,
    releases,
    calendarQueries,
  };
};
