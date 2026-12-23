import * as m from "@deskohub/i18n/paraglide/messages";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import {
  type CheckAvailabilityResult,
  checkAvailabilityResultSchema,
} from "@deskohub/workspace-domain/features/agent-tools/check-availability.schema";
import {
  coworkStayArgument,
  quarterHourTimePattern,
  reservationSelectionFields,
} from "@deskohub/workspace-domain/features/agent-tools/reservation-selection";
import {
  type WorkspaceCoworkCurrentTier,
  workspaceCoworkCurrentTiers,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import type { CoworkStay } from "@deskohub/workspace-domain/features/reservation/cowork-stay";
import type { MeetingRoomReservationDurationKey } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-duration";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval-domain";
import type { ReservationSelection } from "@deskohub/workspace-domain/features/reservation/selection-path";
import {
  findMeetingRoomStartTime,
  getCoworkAvailabilityQueries,
  getMeetingRoomAvailabilityQuery,
  getMeetingRoomStartTimesQuery,
  getOfficeAvailabilityQuery,
  getTableSlotsQuery,
  getWorkspaceAvailabilityRange,
  isCoworkOfferAvailable,
  isMeetingRoomAvailable,
  type WorkspaceAvailability,
  type WorkspaceAvailabilityQuery,
} from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  temporalInstantToLocalDateTimeString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { discoveryTools } from "@deskohub/workspace-ports";
import { Effect, Match, Option, Schema } from "effect";
import { loadAdvisoryOfficeSeatCapacity } from "../office/backend/office-advisory-seat-capacity";
import {
  ensureCoworkStayOpen,
  ensureOfficeOpen,
  getRequestedCoworkTiers,
  isCoworkOfferOpen,
  resolveCoworkDates,
  resolveMeetingRoomSelection,
  resolveOfficeRange,
} from "../reservation/backend/booking-selection";
import { getShareableReservationUrl } from "../reservation/backend/shareable-reservation-url";
import { WorkspaceAvailabilityService } from "../reservation/backend/workspace-availability.service";
import { ensureTeamTableReservationsEnabled } from "../team-table/backend/team-table-release-gate";
import {
  agentToolLocaleField,
  defineAgentTool,
  getAgentToolLocale,
} from "./agent-tool";

const inputSchema = Schema.Struct({
  ...reservationSelectionFields,
  tier: Schema.optionalKey(
    Schema.Literals(workspaceCoworkCurrentTiers).annotate({
      description:
        "Cowork only: open-space or reserved-desk. Both when omitted.",
    })
  ),
  stay: Schema.optionalKey(coworkStayArgument),
  locale: agentToolLocaleField,
});

type CheckAvailabilityInput = typeof inputSchema.Type;

type AvailabilityResult = Omit<
  CheckAvailabilityResult,
  "checked_at" | "note" | "reservation_url"
> & { readonly reservationSelection: ReservationSelection };

export const checkAvailabilityTool = defineAgentTool({
  name: discoveryTools.availability,
  title: "Check Deskohub Workspace availability",
  description:
    "Checks whether a Deskohub Workspace product looks free. For a Team Table, pass the date and the number of people as seats, not a table size, to see available starts and ends, or include both times to check an exact interval. When no table fits the group, available is false; try another date or time, or a smaller group. Answers are advisory; availability is confirmed when the customer books.",
  access: "public",
  readOnly: true,
  unavailableCode: "availability_unavailable",
  input: inputSchema,
  output: checkAvailabilityResultSchema,
  run: Effect.fn("agentTools.checkAvailability")((input) =>
    Effect.succeed({ input }).pipe(
      Effect.let("locale", ({ input }) => getAgentToolLocale(input)),
      Effect.bind("now", () => currentInstant),
      Effect.bind("availability", checkSelectionAvailability),
      Effect.bind("reservationUrl", ({ availability }) =>
        getShareableReservationUrl(availability.reservationSelection).pipe(
          Effect.mapError(
            AgentToolError.unavailable("availability_unavailable")
          )
        )
      ),
      Effect.map(
        ({
          locale,
          now,
          availability: { reservationSelection: _, ...result },
          reservationUrl,
        }): CheckAvailabilityResult => ({
          ...result,
          checked_at: now.toString(),
          note: m.agentToolAvailabilityAdvisoryNote({}, { locale }),
          reservation_url: reservationUrl,
        })
      )
    )
  ),
});

const loadAvailability = (query: WorkspaceAvailabilityQuery) =>
  WorkspaceAvailabilityService.pipe(
    Effect.flatMap((service) => service.getAvailability({ query })),
    Effect.mapError(AgentToolError.unavailable("availability_unavailable"))
  );

type AvailabilitySelection = {
  readonly input: CheckAvailabilityInput;
  readonly now: Temporal.Instant;
};

const checkSelectionAvailability = (selection: AvailabilitySelection) =>
  Match.value(selection.input.family).pipe(
    Match.when("cowork", () => checkCowork(selection)),
    Match.when("meeting-room", () => checkMeetingRoom(selection)),
    Match.when("office", () => checkOffice(selection)),
    Match.when("table", () => checkTable(selection)),
    Match.exhaustive
  );

const checkTable = Effect.fn("agentTools.checkTableAvailability")(function* ({
  input: { date, seats, start_time: startTime, end_time: endTime },
  now,
}: AvailabilitySelection) {
  yield* ensureTeamTableReservationsEnabled.pipe(
    Effect.mapError(AgentToolError.unsupportedFamily)
  );
  if (seats === undefined) {
    return yield* AgentToolError.invalidInput("seats");
  }
  if (startTime !== undefined && !quarterHourTimePattern.test(startTime)) {
    return yield* AgentToolError.invalidInput("start_time");
  }
  if ((startTime === undefined) !== (endTime === undefined)) {
    return yield* AgentToolError.invalidInput(
      startTime === undefined ? "start_time" : "end_time"
    );
  }
  const range = getWorkspaceAvailabilityRange(
    getCurrentWorkspaceDate(now).toString()
  );
  if (date < range.from || date > range.to) {
    return yield* AgentToolError.dateOutOfRange({
      earliest: range.from,
      latest: range.to,
    });
  }

  const query = Option.getOrUndefined(getTableSlotsQuery({ date, seats }));
  if (query === undefined) {
    return yield* AgentToolError.invalidInput("seats");
  }
  const service = yield* WorkspaceAvailabilityService;
  const table = yield* service
    .getTableSlots({
      query,
    })
    .pipe(
      Effect.mapError((cause) =>
        cause._tag === "TeamTableAvailabilityClosed"
          ? AgentToolError.unsupportedFamily()
          : AgentToolError.unavailable("availability_unavailable")(cause)
      )
    );
  const interval =
    startTime !== undefined && endTime !== undefined
      ? { startTime, endTime }
      : undefined;
  const available = interval
    ? table.availableEndsByStart.some(
        ({ startTime, endTimes }) =>
          startTime === interval.startTime &&
          endTimes.some((endTime) => endTime === interval.endTime)
      )
    : table.availableStarts.length > 0;

  return {
    family: "table",
    available,
    days: [{ date, available }],
    ...(!interval && { table }),
    reservationSelection: { kind: "table", date, seats, ...interval },
  } satisfies AvailabilityResult;
});

const checkCowork = Effect.fn("agentTools.checkCoworkAvailability")(
  (selection: AvailabilitySelection) =>
    Effect.succeed(selection).pipe(
      Effect.tap(({ input }) =>
        ensureCoworkStayOpen({ stay: input.stay, entryTier: input.tier }).pipe(
          Effect.mapError(AgentToolError.rejectedSelection)
        )
      ),
      Effect.let("today", ({ now }) => getCurrentWorkspaceDate(now)),
      Effect.bind("dates", ({ input, today }) =>
        resolveCoworkDates({
          date: input.date,
          endDate: input.end_date,
          today,
        }).pipe(Effect.mapError(AgentToolError.rejectedSelection))
      ),
      Effect.bind("tierAvailability", ({ input, today }) =>
        loadCoworkTierAvailability({
          tiers: getRequestedCoworkTiers(input.tier),
          stay: input.stay,
          today,
        })
      ),
      Effect.let("days", toCoworkDays),
      Effect.map(
        ({ input, days }) =>
          ({
            family: "cowork" as const,
            available: days.every((day) => day.available),
            days,
            reservationSelection: {
              kind: "cowork",
              entryTier: input.tier ?? "open-space",
              date: input.date,
              ...(input.stay === "overnight" && { stay: input.stay }),
            },
          }) satisfies AvailabilityResult
      )
    )
);

type CoworkTierAvailability = {
  readonly entryTier: WorkspaceCoworkCurrentTier;
  readonly availability: WorkspaceAvailability;
};

// The page's calendar-range query per tier, so the tool shares its
// cached snapshots instead of filling one per requested range.
const loadCoworkTierAvailability = ({
  tiers,
  stay,
  today,
}: {
  readonly tiers: ReadonlyArray<WorkspaceCoworkCurrentTier>;
  readonly stay: CoworkStay | undefined;
  readonly today: Temporal.PlainDate;
}) =>
  Effect.all(
    tiers.flatMap((entryTier) => {
      const { range } = getCoworkAvailabilityQueries({
        entryTier,
        stay,
        today: today.toString(),
      });
      return range
        ? [
            loadAvailability(range).pipe(
              Effect.map(
                (availability): CoworkTierAvailability => ({
                  entryTier,
                  availability,
                })
              )
            ),
          ]
        : [];
    }),
    { concurrency: "unbounded" }
  );

const toCoworkDays = ({
  dates,
  tierAvailability,
  now,
}: {
  readonly dates: ReadonlyArray<string>;
  readonly tierAvailability: ReadonlyArray<CoworkTierAvailability>;
  readonly now: Temporal.Instant;
}) =>
  dates.map((date) => {
    const offers = tierAvailability.map(({ entryTier, availability }) => ({
      tier: entryTier,
      available:
        isCoworkOfferOpen({ entryTier, date, now }) &&
        isCoworkOfferAvailable(availability, { entryTier, date }),
      workstation_required:
        entryTier === "reserved-desk" &&
        availability.reservedDeskWorkstationRequiredDates.includes(date),
    }));
    return {
      date,
      available: offers.some((offer) => offer.available),
      offers,
    };
  });

const checkMeetingRoom = Effect.fn("agentTools.checkMeetingRoomAvailability")(
  (selection: AvailabilitySelection) =>
    Effect.succeed(selection).pipe(
      Effect.bind("meetingRoom", ({ input, now }) =>
        resolveMeetingRoomSelection({
          date: input.date,
          startTime: input.start_time,
          duration: input.duration,
          now,
        }).pipe(Effect.mapError(AgentToolError.rejectedSelection))
      ),
      Effect.bind("checks", ({ meetingRoom }) =>
        Effect.all(
          {
            availability: loadAvailability(
              getMeetingRoomAvailabilityQuery(meetingRoom.interval)
            ),
            earlySetupAvailable: loadEarlySetupAvailability(meetingRoom),
          },
          { concurrency: "unbounded" }
        )
      ),
      Effect.let("available", ({ checks }) =>
        isMeetingRoomAvailable(checks.availability)
      ),
      Effect.map(({ input, meetingRoom, available, checks }) => {
        const { timeZone } = workspaceSiteConstants.location;

        return {
          family: "meeting-room" as const,
          available,
          days: [{ date: input.date, available }],
          meeting_room: {
            duration: meetingRoom.durationKey,
            starts_at: temporalInstantToLocalDateTimeString({
              instant: Temporal.Instant.from(meetingRoom.interval.startsAt),
              timeZone,
            }),
            ends_at: temporalInstantToLocalDateTimeString({
              instant: Temporal.Instant.from(meetingRoom.interval.endsAt),
              timeZone,
            }),
            early_setup_available: available && checks.earlySetupAvailable,
          },
          reservationSelection: {
            kind: "meeting-room",
            duration: meetingRoom.durationKey,
            startDateTime: meetingRoom.startDateTime,
          },
        } satisfies AvailabilityResult;
      })
    )
);

// The page's start-times query for the selected date, so whether the setup
// time before the start is free follows the reservation page's rule.
const loadEarlySetupAvailability = ({
  durationKey,
  startDateTime,
  interval,
}: {
  readonly durationKey: MeetingRoomReservationDurationKey;
  readonly startDateTime: string;
  readonly interval: ReservationInterval;
}) => {
  const query = getMeetingRoomStartTimesQuery({
    duration: durationKey,
    startDateTime,
  });
  if (!query) return Effect.succeed(false);
  return WorkspaceAvailabilityService.pipe(
    Effect.flatMap((service) => service.getMeetingRoomStartTimes({ query })),
    Effect.map(
      (startTimes) =>
        findMeetingRoomStartTime(
          startTimes,
          Temporal.Instant.from(interval.startsAt)
        )?.earlySetupAvailable ?? false
    ),
    Effect.mapError(AgentToolError.unavailable("availability_unavailable"))
  );
};

const checkOffice = Effect.fn("agentTools.checkOfficeAvailability")(
  (selection: AvailabilitySelection) =>
    Effect.succeed(selection).pipe(
      Effect.tap(() =>
        ensureOfficeOpen.pipe(Effect.mapError(AgentToolError.rejectedSelection))
      ),
      Effect.let("today", ({ now }) => getCurrentWorkspaceDate(now)),
      Effect.bind("range", ({ input, today }) =>
        resolveOfficeRange({
          date: input.date,
          endDate: input.end_date,
          today,
        }).pipe(Effect.mapError(AgentToolError.rejectedSelection))
      ),
      Effect.let("seats", ({ input }) => input.seats ?? 1),
      Effect.bind("office", ({ today }) => loadOfficeAvailability(today)),
      Effect.let("days", ({ range, office }) =>
        range.dates.map((date) => ({
          date,
          available: !office.availability.unavailableDates.includes(date),
        }))
      ),
      Effect.map(
        ({ range, seats, office, days }) =>
          ({
            family: "office" as const,
            available:
              seats <= office.maximumSeats &&
              days.every((day) => day.available),
            days,
            office: { seats, max_seats: office.maximumSeats },
            reservationSelection: {
              kind: "office",
              startsOn: range.startsOn,
              dayCount: range.dates.length,
              seats,
            },
          }) satisfies AvailabilityResult
      )
    )
);

// The page's booking-horizon query, so the tool shares its snapshot.
const loadOfficeAvailability = (today: Temporal.PlainDate) =>
  Effect.all(
    {
      availability: loadAvailability(
        getOfficeAvailabilityQuery(today.toString())
      ),
      maximumSeats: loadAdvisoryOfficeSeatCapacity.pipe(
        Effect.mapError(AgentToolError.unavailable("availability_unavailable"))
      ),
    },
    { concurrency: "unbounded" }
  );
