import {
  type GoogleCalendarError,
  type GoogleCalendarEvent,
  type GoogleCalendarEventQuery,
  GoogleCalendarService,
} from "@deskohub/google-calendar";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  getPlainDatesBetween,
  isMidnight,
  parseInstant,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Data, Effect, Layer, Option } from "effect";
import {
  CalendarResourceConfigLive,
  WorkspaceGoogleCalendarLayer,
} from "../../../shared/backend/config/google-calendar.config";
import { CalendarResourceConfig } from "../../../shared/calendar-resource-config";

const fullMarker = "[workspace:full]";
const partialMarker = "[workspace:partial]";

export type WorkspaceCalendarLimitation = Data.TaggedEnum<{
  FullyOccupied: {
    readonly date: string;
    readonly sourceEventId: string;
    readonly summary?: string;
  };
  PartiallyOccupied: {
    readonly date: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly sourceEventId: string;
    readonly summary?: string;
  };
}>;

export const WorkspaceCalendarLimitation =
  Data.taggedEnum<WorkspaceCalendarLimitation>();

export interface IGoogleCalendarWorkspaceLimitationsService {
  readonly listLimitations: (
    query: GoogleCalendarEventQuery
  ) => Effect.Effect<
    readonly WorkspaceCalendarLimitation[],
    GoogleCalendarError
  >;
}

export class GoogleCalendarWorkspaceLimitationsService extends Context.Service<
  GoogleCalendarWorkspaceLimitationsService,
  IGoogleCalendarWorkspaceLimitationsService
>()(
  "@deskohub-workspace/reservation/GoogleCalendarWorkspaceLimitationsService"
) {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const calendar = yield* GoogleCalendarService;
      const { workspaceLimitationsCalendarId } = yield* CalendarResourceConfig;

      const listLimitations = Effect.fn(
        "GoogleCalendarWorkspaceLimitationsService.listLimitations"
      )(
        function* (query: GoogleCalendarEventQuery) {
          yield* Effect.annotateLogsScoped(query);
          yield* Effect.logInfo(
            "Google Calendar workspace limitations load started"
          );

          const events = yield* calendar.listEvents({
            ...query,
            calendarId: workspaceLimitationsCalendarId,
          });
          const limitations = events
            .flatMap((event) => toWorkspaceCalendarLimitations(event))
            .filter((limitation) => isLimitationInRange(limitation, query));

          yield* Effect.annotateLogsScoped({
            limitationCount: limitations.length,
          });
          yield* Effect.logInfo(
            "Google Calendar workspace limitations load completed"
          );

          return limitations;
        },
        (effect, query) =>
          effect.pipe(
            Effect.scoped,
            Effect.annotateLogs({ from: query.from, to: query.to }),
            Effect.tapError((cause) =>
              Effect.logError(
                "Google Calendar workspace limitations load failed",
                { cause }
              )
            )
          )
      );

      return { listLimitations };
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.merge(CalendarResourceConfigLive, WorkspaceGoogleCalendarLayer)
    )
  );
}

const toWorkspaceCalendarLimitations = (
  event: GoogleCalendarEvent
): readonly WorkspaceCalendarLimitation[] => {
  if (event.status === "cancelled") {
    return [];
  }

  const source = getLimitationSource(event);

  if (!source) {
    return [];
  }

  const marker = getLimitationMarker(event);

  if (marker === fullMarker) {
    return getEventDates(event).map((date) =>
      WorkspaceCalendarLimitation.FullyOccupied({ date, ...source })
    );
  }

  if (marker === partialMarker) {
    return toPartiallyOccupiedLimitations(event, source);
  }

  return [];
};

type LimitationSource = Pick<
  WorkspaceCalendarLimitation,
  "sourceEventId" | "summary"
>;

/** The event a limitation came from, or nothing when it has no id. */
const getLimitationSource = (
  event: GoogleCalendarEvent
): LimitationSource | undefined => {
  const summary = event.summary?.trim();
  const sourceEventId = event.id ?? event.iCalUID;

  if (!sourceEventId) {
    return undefined;
  }

  return { sourceEventId, ...(summary && { summary }) };
};

/** The limitation marker in the event description; full wins over partial. */
const getLimitationMarker = (event: GoogleCalendarEvent) => {
  const normalizedDescription =
    event.description?.trim().toLocaleLowerCase("en-US") ?? "";

  return [fullMarker, partialMarker].find((marker) =>
    normalizedDescription.includes(marker)
  );
};

/** One limitation per Prague day the event covers, each with that day's hours. */
const toPartiallyOccupiedLimitations = (
  event: GoogleCalendarEvent,
  source: LimitationSource
): readonly WorkspaceCalendarLimitation[] => {
  const start = toWorkspaceDateTime(event.start);
  const end = toWorkspaceDateTime(event.end);

  if (!start || !end) {
    return [];
  }

  return getTimedEventDates(start, end).map((date) =>
    WorkspaceCalendarLimitation.PartiallyOccupied({
      date: date.toString(),
      startsAt: date.equals(start.toPlainDate())
        ? toLocalTime(start)
        : startOfDay,
      endsAt: date.equals(end.toPlainDate()) ? toLocalTime(end) : endOfDay,
      ...source,
    })
  );
};

const startOfDay = "00:00";
/** The midnight that ends a day, so it never reads as the one that starts it. */
const endOfDay = "24:00";

const toLocalTime = (dateTime: Temporal.ZonedDateTime) =>
  dateTime.toPlainTime().toString({ smallestUnit: "minute" });

const getEventDates = (event: GoogleCalendarEvent): readonly string[] => {
  const allDayStart = event.start?.date;
  const allDayEnd = event.end?.date;

  if (allDayStart && allDayEnd) {
    return getPlainDatesBetween(
      Temporal.PlainDate.from(allDayStart),
      Temporal.PlainDate.from(allDayEnd).subtract({ days: 1 })
    ).map(String);
  }

  const start = toWorkspaceDateTime(event.start);

  if (!start) {
    return allDayStart ? [allDayStart] : [];
  }

  const end = toWorkspaceDateTime(event.end);
  return (end ? getTimedEventDates(start, end) : [start.toPlainDate()]).map(
    String
  );
};

/** The Prague days a timed event covers; one that ends at midnight leaves out the day it ends on. */
const getTimedEventDates = (
  start: Temporal.ZonedDateTime,
  end: Temporal.ZonedDateTime
) =>
  getPlainDatesBetween(
    start.toPlainDate(),
    isMidnight(end)
      ? end.toPlainDate().subtract({ days: 1 })
      : end.toPlainDate()
  );

const toWorkspaceDateTime = (
  value: GoogleCalendarEvent["start"]
): Temporal.ZonedDateTime | undefined => {
  const dateTime = value?.dateTime;

  if (!dateTime) {
    return undefined;
  }

  const { timeZone } = workspaceSiteConstants.location;
  return parseInstant(dateTime).pipe(
    Option.map((instant) => instant.toZonedDateTimeISO(timeZone)),
    Option.getOrElse(() =>
      Temporal.PlainDateTime.from(dateTime)
        .toZonedDateTime(value.timeZone ?? timeZone)
        .withTimeZone(timeZone)
    )
  );
};

const isLimitationInRange = (
  limitation: WorkspaceCalendarLimitation,
  query: GoogleCalendarEventQuery
) => limitation.date >= query.from && limitation.date <= query.to;
