import { meetingRoomReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import type {
  MeetingRoomStartTimesQuery,
  MeetingRoomUnavailableDatesQuery,
  TableSlotsQuery,
  WorkspaceAvailabilityQuery,
} from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import { Effect } from "effect";
import type { HostServiceFailure } from "../../../shared/host-service-failure";
import { PayState } from "../../checkout/backend/checkout/pay-state";
import { PayableCheckout } from "../../checkout/backend/checkout/payable-checkout.service";
import { recoverReplacementPayState } from "../../checkout/backend/checkout/replacement-pay-state";
import {
  type WorkspaceAvailabilityOccupancyExclusion,
  WorkspaceAvailabilityService,
} from "./workspace-availability.service";
import { recoverReplacementOccupancyExclusion } from "./workspace-availability-replacement";

/**
 * The occupancy that is the customer's own: only the verified booking of the
 * signed Pay state they hold, only for the same reservation kind, and only
 * while that booking is held, being paid or paid. The state says whose booking
 * it is, so it may have expired: a payment can outlast it. An invalid or
 * foreign state excludes nothing; the effect fails only when the booking
 * cannot be looked up.
 */
export const verifyReplacementOccupancyExclusion = Effect.fn(
  "workspaceAvailability.verifyReplacementOccupancyExclusion"
)(function* ({
  kind,
  replacementToken,
}: {
  readonly kind: WorkspaceAvailabilityQuery["kind"];
  readonly replacementToken?: string;
}) {
  const token = replacementToken?.trim();
  if (!token) return undefined;

  const state = yield* PayState.inspect(token).pipe(recoverReplacementPayState);
  if (!state || state.reservation.kind !== kind) return undefined;

  const payableCheckout = yield* PayableCheckout;
  const own = yield* payableCheckout.findOwnBooking(state);
  if (!own) return undefined;
  const { dotyposReservationId } = own;
  return {
    dotyposReservationId,
    isPaidNow: Effect.suspend(() => payableCheckout.findOwnBooking(state)).pipe(
      Effect.map(
        (current) =>
          current?.isPaid === true &&
          current.dotyposReservationId === dotyposReservationId
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Own booking's payment could not be read again", {
          cause,
        }).pipe(Effect.as(false))
      )
    ),
  } satisfies WorkspaceAvailabilityOccupancyExclusion;
});

const loadOccupancyExclusion = (
  kind: WorkspaceAvailabilityQuery["kind"],
  replacementToken: string | undefined
) =>
  verifyReplacementOccupancyExclusion({ kind, replacementToken }).pipe(
    recoverReplacementOccupancyExclusion
  );

/**
 * Advisory availability for one query in this process, excluding a verified
 * replacement. While the replacement's hold cannot be looked up it loads
 * ordinary availability.
 */
export const loadLocalAvailability = Effect.fnUntraced(function* ({
  query,
  replacementToken,
}: {
  readonly query: WorkspaceAvailabilityQuery;
  readonly replacementToken?: string;
}) {
  const occupancyExclusion = yield* loadOccupancyExclusion(
    query.kind,
    replacementToken
  );
  const service = yield* WorkspaceAvailabilityService;
  return yield* service.getAvailability({ query, occupancyExclusion });
});

/** Advisory free meeting-room starts for one date, like `loadLocalAvailability`. */
export const loadLocalMeetingRoomStartTimes = Effect.fnUntraced(function* ({
  query,
  replacementToken,
}: {
  readonly query: MeetingRoomStartTimesQuery;
  readonly replacementToken?: string;
}) {
  const occupancyExclusion = yield* loadOccupancyExclusion(
    query.kind,
    replacementToken
  );
  const service = yield* WorkspaceAvailabilityService;
  return yield* service.getMeetingRoomStartTimes({ query, occupancyExclusion });
});

/** Advisory table slots for one query, like `loadLocalAvailability`. */
export const loadLocalTableSlots = Effect.fnUntraced(function* ({
  query,
  replacementToken,
}: {
  readonly query: TableSlotsQuery;
  readonly replacementToken?: string;
}) {
  const occupancyExclusion = yield* loadOccupancyExclusion(
    query.kind,
    replacementToken
  );
  const service = yield* WorkspaceAvailabilityService;
  return yield* service.getTableSlots({ query, occupancyExclusion });
});

/**
 * Advisory meeting-room calendar for a date range, like
 * `loadLocalAvailability`.
 */
export const loadLocalMeetingRoomUnavailableDates = Effect.fnUntraced(
  function* ({
    query,
    replacementToken,
  }: {
    readonly query: MeetingRoomUnavailableDatesQuery;
    readonly replacementToken?: string;
  }) {
    const occupancyExclusion = yield* loadOccupancyExclusion(
      meetingRoomReservationKind,
      replacementToken
    );
    const service = yield* WorkspaceAvailabilityService;
    return yield* service.getMeetingRoomUnavailableDates({
      query,
      occupancyExclusion,
    });
  }
);

type OverTransport<
  Input,
  Load extends Effect.Effect<unknown, unknown, unknown>,
> = (
  input: Input
) => Effect.Effect<
  Effect.Success<Load>,
  Effect.Error<Load> | HostServiceFailure,
  Effect.Services<Load>
>;

/**
 * The availability reads a host serves, each excluding a verified
 * replacement. The Next app may read them over its backend transport; the
 * backend container reads them in process.
 */
export interface WorkspaceAvailabilityLoads {
  readonly availability: OverTransport<
    Parameters<typeof loadLocalAvailability>[0],
    ReturnType<typeof loadLocalAvailability>
  >;
  readonly meetingRoomStartTimes: OverTransport<
    Parameters<typeof loadLocalMeetingRoomStartTimes>[0],
    ReturnType<typeof loadLocalMeetingRoomStartTimes>
  >;
  readonly tableSlots: OverTransport<
    Parameters<typeof loadLocalTableSlots>[0],
    ReturnType<typeof loadLocalTableSlots>
  >;
  readonly meetingRoomUnavailableDates: OverTransport<
    Parameters<typeof loadLocalMeetingRoomUnavailableDates>[0],
    ReturnType<typeof loadLocalMeetingRoomUnavailableDates>
  >;
}

/** The availability reads of a host that reads them in process. */
export const localWorkspaceAvailabilityLoads: WorkspaceAvailabilityLoads = {
  availability: loadLocalAvailability,
  meetingRoomStartTimes: loadLocalMeetingRoomStartTimes,
  tableSlots: loadLocalTableSlots,
  meetingRoomUnavailableDates: loadLocalMeetingRoomUnavailableDates,
};
