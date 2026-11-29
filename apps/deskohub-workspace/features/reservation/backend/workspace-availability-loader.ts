import { baseLocale } from "@deskohub/i18n/locale-registry";
import {
  type makeWorkspaceRpcClient,
  ReservationAvailabilityQueryRejected,
} from "@deskohub/workspace-rpc";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { PayState } from "@/features/checkout/backend/checkout/pay-state";
import {
  localPayableCheckout,
  PayableCheckout,
} from "@/features/checkout/backend/checkout/payable-checkout.service";
import { recoverReplacementPayState } from "@/features/checkout/backend/checkout/replacement-pay-state";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@/features/passes/backend/cowork-passes-release-gate";
import { isReservationSupersedable } from "@/features/reservation/backend/reservation-supersession";
import { meetingRoomReservationKind } from "@/features/reservation/reservation-kind";
import type {
  MeetingRoomStartTimesQuery,
  MeetingRoomUnavailableDatesQuery,
  PreloadedWorkspaceAvailability,
  TableSlotsQuery,
  WorkspaceAvailability,
  WorkspaceAvailabilityQuery,
} from "@/features/reservation/workspace-availability";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { TeamTableReleaseGateForRun } from "@/features/team-table/backend/team-table-release-gate-run";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { reservationReadsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { pagePreload } from "./page-preload";
import {
  AvailabilityQueryInvalid,
  TeamTableAvailabilityClosed,
  WorkspaceAvailabilityService,
} from "./workspace-availability.service";
import { recoverReplacementOccupancyExclusion } from "./workspace-availability-replacement";

/** The services availability loads with replacement exclusion depend on. */
export const WorkspaceAvailabilityLoaderLive = Layer.mergeAll(
  WorkspaceAvailabilityService.Live,
  localPayableCheckout,
  SealedStateKeys.Default
);

/**
 * The occupancy a replacement may ignore: only the verified current hold of
 * the signed Pay state being replaced, only for the same reservation kind, and
 * only while that hold is still payable and no payment is pending or done. An
 * invalid or foreign replacement excludes nothing; the effect fails only when
 * the current hold cannot be looked up.
 */
const verifyReplacementOccupancyExclusion = Effect.fn(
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

  const state = yield* PayState.open(token).pipe(recoverReplacementPayState);
  if (!state || state.reservation.kind !== kind) return undefined;

  const payableCheckout = yield* PayableCheckout;
  return yield* payableCheckout.reconfirm(state).pipe(
    Effect.map(({ reservation }) =>
      isReservationSupersedable(reservation)
        ? { dotyposReservationId: reservation.dotyposReservationId }
        : undefined
    ),
    Effect.catchTag("CheckoutUnavailableError", () => Effect.succeed(undefined))
  );
});

const availabilityViaTransport = <A, E, R, RpcError>(
  local: Effect.Effect<A, E, R>,
  remote: (
    client: Effect.Success<ReturnType<typeof makeWorkspaceRpcClient>>,
    gates: { readonly coworkPasses: boolean; readonly teamTable: boolean }
  ) => Effect.Effect<A, RpcError>
) =>
  Effect.gen(function* () {
    const { transport, preview } = yield* reservationReadsBackend;
    if (transport === "local") return yield* local;

    const [coworkPasses, teamTable] = yield* Effect.all([
      CoworkPassesReleaseGate.isOpen.pipe(
        Effect.provide(CoworkPassesReleaseGateForRun)
      ),
      TeamTableReleaseGate.isOpen.pipe(
        Effect.provide(TeamTableReleaseGateForRun)
      ),
    ]);
    return yield* withWorkspaceRpcClient(
      RequestCaller.public(baseLocale),
      preview,
      (client) => remote(client, { coworkPasses, teamTable })
    );
  });

const handleAvailabilityQueryRejection = (error: {
  readonly reason: ReservationAvailabilityQueryRejected["reason"];
}): Effect.Effect<
  never,
  AvailabilityQueryInvalid | TeamTableAvailabilityClosed
> =>
  error.reason === "invalid"
    ? Effect.fail(
        new AvailabilityQueryInvalid({
          message: "Invalid workspace availability query",
        })
      )
    : Effect.fail(new TeamTableAvailabilityClosed());

/**
 * Advisory availability for one query, excluding a verified replacement.
 * While the replacement's hold cannot be looked up it loads ordinary
 * availability.
 */
export const loadAvailability = Effect.fn("workspaceAvailability.load")(
  function* ({
    query,
    replacementToken,
  }: {
    readonly query: WorkspaceAvailabilityQuery;
    readonly replacementToken?: string;
  }) {
    return yield* availabilityViaTransport(
      Effect.gen(function* () {
        const occupancyExclusion = yield* verifyReplacementOccupancyExclusion({
          kind: query.kind,
          replacementToken,
        }).pipe(recoverReplacementOccupancyExclusion);
        const service = yield* WorkspaceAvailabilityService;
        return yield* service.getAvailability({ query, occupancyExclusion });
      }),
      (client, gates) =>
        client
          .reservationAvailability({
            ...gates,
            query,
            ...(replacementToken && { replacementToken }),
          })
          .pipe(
            Effect.catchTag(
              "ReservationAvailabilityQueryRejected",
              handleAvailabilityQueryRejection
            )
          )
    );
  }
);

/**
 * Advisory free meeting-room starts for one date, excluding a verified
 * replacement like `loadAvailability`.
 */
export const loadMeetingRoomStartTimes = Effect.fn(
  "workspaceAvailability.loadMeetingRoomStartTimes"
)(function* ({
  query,
  replacementToken,
}: {
  readonly query: MeetingRoomStartTimesQuery;
  readonly replacementToken?: string;
}) {
  return yield* availabilityViaTransport(
    Effect.gen(function* () {
      const occupancyExclusion = yield* verifyReplacementOccupancyExclusion({
        kind: query.kind,
        replacementToken,
      }).pipe(recoverReplacementOccupancyExclusion);
      const service = yield* WorkspaceAvailabilityService;
      return yield* service.getMeetingRoomStartTimes({
        query,
        occupancyExclusion,
      });
    }),
    (client, gates) =>
      client
        .meetingRoomStartTimes({
          ...gates,
          query,
          ...(replacementToken && { replacementToken }),
        })
        .pipe(
          Effect.catchTag(
            "ReservationAvailabilityQueryRejected",
            handleAvailabilityQueryRejection
          )
        )
  );
});

export const loadTableSlots = Effect.fn("workspaceAvailability.loadTableSlots")(
  function* ({
    query,
    replacementToken,
  }: {
    readonly query: TableSlotsQuery;
    readonly replacementToken?: string;
  }) {
    return yield* availabilityViaTransport(
      Effect.gen(function* () {
        const occupancyExclusion = yield* verifyReplacementOccupancyExclusion({
          kind: query.kind,
          replacementToken,
        }).pipe(recoverReplacementOccupancyExclusion);
        const service = yield* WorkspaceAvailabilityService;
        return yield* service.getTableSlots({ query, occupancyExclusion });
      }),
      (client, gates) =>
        client
          .tableSlots({
            ...gates,
            query,
            ...(replacementToken && { replacementToken }),
          })
          .pipe(
            Effect.catchTag(
              "ReservationAvailabilityQueryRejected",
              handleAvailabilityQueryRejection
            )
          )
    );
  }
);

/**
 * Advisory meeting-room calendar for a date range, excluding a verified
 * replacement like `loadAvailability`.
 */
export const loadMeetingRoomUnavailableDates = Effect.fn(
  "workspaceAvailability.loadMeetingRoomUnavailableDates"
)(function* ({
  query,
  replacementToken,
}: {
  readonly query: MeetingRoomUnavailableDatesQuery;
  readonly replacementToken?: string;
}) {
  return yield* availabilityViaTransport(
    Effect.gen(function* () {
      const occupancyExclusion = yield* verifyReplacementOccupancyExclusion({
        kind: meetingRoomReservationKind,
        replacementToken,
      }).pipe(recoverReplacementOccupancyExclusion);
      const service = yield* WorkspaceAvailabilityService;
      return yield* service.getMeetingRoomUnavailableDates({
        query,
        occupancyExclusion,
      });
    }),
    (client, gates) =>
      client
        .meetingRoomUnavailableDates({
          ...gates,
          query,
          ...(replacementToken && { replacementToken }),
        })
        .pipe(
          Effect.catchTag(
            "ReservationAvailabilityQueryRejected",
            handleAvailabilityQueryRejection
          )
        )
  );
});

type AvailabilityPreload = {
  readonly queries: ReadonlyArray<WorkspaceAvailabilityQuery>;
  readonly replacementToken?: string;
};

const collectPreloadedAvailability = <E>(
  queries: readonly WorkspaceAvailabilityQuery[],
  load: (
    query: WorkspaceAvailabilityQuery
  ) => Effect.Effect<WorkspaceAvailability, E>
) =>
  Effect.forEach(
    queries,
    (query) =>
      load(query).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Exit.isFailure(exit)
            ? Effect.logWarning(
                "Preloaded workspace availability failed; the client loads it",
                { cause: exit.cause, kind: query.kind }
              )
            : Effect.void
        ),
        Effect.flatMap((exit) => {
          if (Exit.isSuccess(exit)) {
            const preloaded: PreloadedWorkspaceAvailability = {
              query,
              availability: exit.value,
              loadedAt: Date.now(),
            };
            return Effect.succeed([preloaded]);
          }
          const error = Option.getOrUndefined(
            Cause.findErrorOption(exit.cause)
          );
          return error instanceof ReservationAvailabilityQueryRejected &&
            error.reason === "replacement-lookup-unavailable"
            ? Effect.fail(error)
            : Effect.succeed([]);
        })
      ),
    { concurrency: "unbounded" }
  ).pipe(Effect.map((results) => results.flat()));

/**
 * Availability for the queries a reservation page renders first. A query that
 * fails is omitted for the client to load, so the page never fails on it.
 * All queries share one page kind and replacement.
 */
const preloadLocalAvailability = Effect.fn(
  "workspaceAvailability.preloadLocal"
)(function* ({ queries, replacementToken }: AvailabilityPreload) {
  const [firstQuery] = queries;
  if (!firstQuery) return [];

  // Without the replacement's hold the page would show the customer's own
  // hold as occupied, so it leaves every query to the client, which retries
  // the lookup.
  const exclusionExit = yield* verifyReplacementOccupancyExclusion({
    kind: firstQuery.kind,
    replacementToken,
  }).pipe(Effect.exit);
  if (Exit.isFailure(exclusionExit)) {
    yield* Effect.logWarning(
      "Preloaded workspace availability could not verify the replacement; the client loads it",
      { cause: exclusionExit.cause, kind: firstQuery.kind }
    );
    return [];
  }
  const occupancyExclusion = exclusionExit.value;
  const service = yield* WorkspaceAvailabilityService;
  return yield* collectPreloadedAvailability(queries, (query) =>
    service.getAvailability({ query, occupancyExclusion })
  );
});

export const preloadAvailability = Effect.fn("workspaceAvailability.preload")(
  (input: AvailabilityPreload) =>
    input.queries.length === 0
      ? Effect.succeed([])
      : availabilityViaTransport(
          preloadLocalAvailability(input),
          (client, gates) =>
            collectPreloadedAvailability(input.queries, (query) =>
              client.reservationAvailability({
                ...gates,
                query,
                requireReplacementLookup: true,
                ...(input.replacementToken && {
                  replacementToken: input.replacementToken,
                }),
              })
            )
        ).pipe(
          Effect.catchTag("ReservationAvailabilityQueryRejected", () =>
            Effect.succeed([])
          )
        )
);

/**
 * The page's availability preload with its live services, bounded by the page
 * preload deadline. Nothing it fails or runs late on, including building those
 * services, fails the page: the client loads whatever is missing.
 */
export const preloadPageAvailability = (input: AvailabilityPreload) =>
  preloadAvailability(input).pipe(
    Effect.provide(WorkspaceAvailabilityLoaderLive),
    Effect.scoped,
    pagePreload("workspace availability")
  );
