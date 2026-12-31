import { DotyposService } from "@deskohub/dotypos";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import {
  ReservationAvailabilityQueryRejected,
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Layer } from "effect";
import {
  answerFailure,
  logUnavailableFailure,
} from "../../shared/answer-unavailable";
import {
  ContainerCalendarResources,
  ContainerCheckoutGoogleCalendar,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { previewHostConfiguration } from "../../shared/preview-host-configuration";
import { isRejectedToken } from "../../shared/sealed-state-error";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { PayableCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import { PaymentAttemptRepository } from "../checkout/backend/repositories/payment-attempt.repository";
import { readFaqOccupancyStats } from "../faq/backend/faq-occupancy";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { readOfficeReservationSeatCapacity } from "../office/backend/office-reservation-capacity";
import { CoworkPassesReleaseGateForRun } from "../passes/backend/cowork-passes-release-gate";
import { TeamTableInventory } from "../team-table/backend/team-table-inventory";
import { TeamTableReleaseGateForRun } from "../team-table/backend/team-table-release-gate-run";
import { AvailabilityClaims } from "./backend/availability-claims";
import { AdvisoryAvailabilityInventory } from "./backend/availability-inventory";
import { GoogleCalendarWorkspaceLimitationsService } from "./backend/google-calendar-workspace-limitations.service";
import { toReservationRecord } from "./backend/reservation-record";
import {
  AvailabilityGates,
  AvailabilityQueryInvalid,
  type IWorkspaceAvailabilityService,
  TeamTableAvailabilityClosed,
  WorkspaceAvailabilityLive,
  type WorkspaceAvailabilityOccupancyExclusion,
  WorkspaceAvailabilityService,
} from "./backend/workspace-availability.service";
import { verifyReplacementOccupancyExclusion } from "./backend/workspace-availability-loads";

type AvailabilityQueryContext = {
  readonly replacementToken?: string;
  readonly requireReplacementLookup?: true;
  readonly coworkPasses: boolean;
  readonly teamTable: boolean;
};

const orUnavailable = answerFailure(
  () => new ReservationAvailabilityUnavailable()
);

/** The booking the caller replaces couldn't be looked up. */
class ReplacementLookupFailed extends Data.TaggedError(
  "ReplacementLookupFailed"
)<{ readonly cause: unknown }> {}

const orQueryRejected = answerFailure(
  (error) => {
    if (error instanceof AvailabilityQueryInvalid) {
      return new ReservationAvailabilityQueryRejected({ reason: "invalid" });
    }
    if (error instanceof TeamTableAvailabilityClosed) {
      return new ReservationAvailabilityQueryRejected({
        reason: "team-table-closed",
      });
    }
    if (error instanceof ReplacementLookupFailed) {
      return new ReservationAvailabilityQueryRejected({
        reason: "replacement-lookup-unavailable",
      });
    }
    return new ReservationAvailabilityUnavailable();
  },
  (error) =>
    error instanceof AvailabilityQueryInvalid ||
    error instanceof TeamTableAvailabilityClosed ||
    (error instanceof ReplacementLookupFailed && isRejectedToken(error.cause))
);

const calendarLimitations = (calendar: typeof ContainerGoogleCalendar) =>
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(Layer.merge(ContainerCalendarResources, calendar))
  );

const limitations = calendarLimitations(ContainerGoogleCalendar);

const availabilityRuntime = (calendar: typeof limitations) => {
  const inventoryProviders = Layer.merge(ContainerDotypos, calendar);

  const availabilityDependencies = Layer.mergeAll(
    AdvisoryAvailabilityInventory.Provider.pipe(
      Layer.provide(inventoryProviders)
    ),
    AvailabilityClaims.Default,
    TeamTableInventory.Default
  );

  return (gates: Layer.Layer<AvailabilityGates>) =>
    WorkspaceAvailabilityLive.pipe(
      Layer.provide(Layer.merge(availabilityDependencies, gates)),
      Layer.provideMerge(inventoryProviders)
    );
};

const decidedGates = ({
  coworkPasses,
  teamTable,
}: Pick<AvailabilityQueryContext, "coworkPasses" | "teamTable">) =>
  Layer.succeed(AvailabilityGates, {
    coworkPasses: Effect.succeed(coworkPasses),
    teamTable: Effect.succeed(teamTable),
  });

const installedAvailabilityGates = AvailabilityGates.FromReleaseGates.pipe(
  Layer.provide(
    Layer.merge(CoworkPassesReleaseGateForRun, TeamTableReleaseGateForRun)
  ),
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

// Checkout already decided its offers. A public preview query must use
// the paired API's own releases even when the caller supplied other choices.
const checkoutRuntime = availabilityRuntime(
  calendarLimitations(ContainerCheckoutGoogleCalendar)
);
export const checkoutReservationAvailabilityRuntime = (
  release: Pick<AvailabilityQueryContext, "coworkPasses" | "teamTable">
) => checkoutRuntime(decidedGates(release));

const reservationAvailabilityRuntime = availabilityRuntime(limitations);

const replacementServices = PayableCheckout.Default.pipe(
  Layer.provide(PaymentAttemptRepository.Default),
  Layer.provideMerge(SealedStateKeys.Default)
);

const queryAvailability = <A, E>(
  kind: WorkspaceReservationKind,
  input: AvailabilityQueryContext,
  run: (
    service: IWorkspaceAvailabilityService,
    exclusion: WorkspaceAvailabilityOccupancyExclusion | undefined
  ) => Effect.Effect<A, E>
) => {
  const availability = reservationAvailabilityRuntime(
    Layer.unwrap(
      Effect.map(Effect.context<never>(), (host) =>
        previewHostConfiguration(host)
          ? installedAvailabilityGates
          : decidedGates(input)
      )
    )
  );
  return Effect.gen(function* () {
    const service = yield* WorkspaceAvailabilityService;
    const replacement = input.replacementToken
      ? verifyReplacementOccupancyExclusion({
          kind,
          replacementToken: input.replacementToken,
        }).pipe(Effect.provide(replacementServices))
      : Effect.undefined;
    const exclusion = yield* input.requireReplacementLookup
      ? replacement.pipe(
          Effect.mapError((cause) => new ReplacementLookupFailed({ cause }))
        )
      : replacement.pipe(
          // Without the booking to leave out, its own seats read as taken.
          Effect.catch((error) =>
            isRejectedToken(error)
              ? Effect.undefined
              : Effect.as(
                  logUnavailableFailure("replacement-ignored", error),
                  undefined
                )
          )
        );
    return yield* run(service, exclusion);
  }).pipe(Effect.provide(availability), orQueryRejected);
};

export const ReservationAvailabilityRpcHandlers =
  ReservationAvailabilityRpcs.toLayer(
    ReservationAvailabilityRpcs.of({
      "ReservationAvailability.query": (input) =>
        queryAvailability(
          input.query.kind,
          input,
          (service, occupancyExclusion) =>
            service.getAvailability({ query: input.query, occupancyExclusion })
        ),
      "ReservationAvailability.meetingStartTimes": (input) =>
        queryAvailability(
          input.query.kind,
          input,
          (service, occupancyExclusion) =>
            service.getMeetingRoomStartTimes({
              query: input.query,
              occupancyExclusion,
            })
        ),
      "ReservationAvailability.tableSlots": (input) =>
        queryAvailability(
          input.query.kind,
          input,
          (service, occupancyExclusion) =>
            service.getTableSlots({ query: input.query, occupancyExclusion })
        ),
      "ReservationAvailability.meetingDates": (input) =>
        queryAvailability(
          "meeting-room",
          input,
          (service, occupancyExclusion) =>
            service.getMeetingRoomUnavailableDates({
              query: input.query,
              occupancyExclusion,
            })
        ),
      "ReservationAvailability.tables": () =>
        Effect.flatMap(DotyposService, (service) => service.getTables()).pipe(
          Effect.provide(ContainerDotypos),
          orUnavailable
        ),
      "ReservationAvailability.activeReservations": ({ startsAt, endsAt }) =>
        Effect.flatMap(DotyposService, (service) =>
          service.listActiveReservationsOverlapping({
            startDate: new Date(startsAt),
            endDate: new Date(endsAt),
          })
        ).pipe(
          Effect.map((records) => records.map(toReservationRecord)),
          Effect.provide(ContainerDotypos),
          orUnavailable
        ),
      "ReservationAvailability.calendarLimitations": (input) =>
        Effect.flatMap(GoogleCalendarWorkspaceLimitationsService, (calendar) =>
          calendar.listLimitations(input)
        ).pipe(Effect.provide(limitations), orUnavailable),
      "ReservationAvailability.officeSeatCapacity": () =>
        readOfficeReservationSeatCapacity().pipe(
          Effect.provide(ContainerDotypos),
          orUnavailable
        ),
      "ReservationAvailability.faqOccupancy": () =>
        readFaqOccupancyStats().pipe(
          Effect.provide(ContainerDotypos),
          orUnavailable
        ),
    })
  );
