import type { DotyposTable } from "@deskohub/dotypos";
import type { GoogleCalendarEventQuery } from "@deskohub/google-calendar";
import type {
  CalendarDefinitionsSchema,
  CalendarSalesSchema,
  CalendarSalesSourceResult,
} from "@deskohub/workspace-backend/features/discounts/calendar-discount-source";
import type { FaqOccupancyStats } from "@deskohub/workspace-backend/features/faq/backend/faq-occupancy";
import type { WorkspaceCalendarLimitation } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import type { ReservationRecord } from "@deskohub/workspace-backend/features/reservation/backend/reservation-record";
import { type Cause, type Config, Context, Effect, type Option } from "effect";

/** Public reservation reads answered by a remote Workspace backend. */
export interface RemoteReservationReads {
  readonly tables: Effect.Effect<readonly DotyposTable[], Cause.YieldableError>;
  readonly activeReservations: (interval: {
    readonly startsAt: string;
    readonly endsAt: string;
  }) => Effect.Effect<readonly ReservationRecord[], Cause.YieldableError>;
  readonly calendarLimitations: (
    query: GoogleCalendarEventQuery
  ) => Effect.Effect<
    readonly WorkspaceCalendarLimitation[],
    Cause.YieldableError
  >;
  /** Null means this API revision only supports the combined read. */
  readonly calendarSales: (
    bookingDate: string
  ) => Effect.Effect<
    typeof CalendarSalesSchema.Type | null,
    Cause.YieldableError
  >;
  readonly calendarDefinitions: (
    ids: readonly string[]
  ) => Effect.Effect<
    typeof CalendarDefinitionsSchema.Type | null,
    Cause.YieldableError
  >;
  readonly calendarDiscounts: (
    bookingDate: string
  ) => Effect.Effect<CalendarSalesSourceResult, Cause.YieldableError>;
  readonly officeSeatCapacity: Effect.Effect<number, Cause.YieldableError>;
  readonly faqOccupancy: Effect.Effect<FaqOccupancyStats, Cause.YieldableError>;
}

/**
 * Where public reservation reads run: `None` reads in this process, `Some`
 * reads through a remote backend. The Workspace transport edge binds it from
 * the deployment's settings, so services that read reservations stay free
 * of the deployment configuration and the RPC client.
 */
export class ReservationReadsBackend extends Context.Service<
  ReservationReadsBackend,
  {
    readonly remote: Effect.Effect<
      Option.Option<RemoteReservationReads>,
      Cause.YieldableError | Config.ConfigError
    >;
  }
>()("@deskohub-workspace/rpc/ReservationReadsBackend") {}

/** The remote backend public reservation reads use, resolved on every read. */
export const remoteReservationReads = Effect.flatMap(
  ReservationReadsBackend,
  ({ remote }) => remote
);
