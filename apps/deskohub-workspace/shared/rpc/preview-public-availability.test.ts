import { DotyposReservationIdSchema } from "@deskohub/dotypos";
import { CallerContext } from "@deskohub/workspace-rpc";
import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import {
  ReservationAvailabilityQueryRejected,
  ReservationAvailabilityRpcs,
  ReservationAvailabilityUnavailable,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { WorkspaceDatabase } from "@/db/database.service";
import { sealSyntheticCoworkReplacement } from "@/features/checkout/backend/checkout/pay-state.test-utils";
import {
  localPayableCheckout as originalLocalPayableCheckout,
  type PayableReservation,
} from "@/features/checkout/backend/checkout/payable-checkout.service";
import { PayableCheckoutMock } from "@/features/checkout/backend/checkout/payable-checkout.service.mock";
import {
  type IWorkspaceAvailabilityService,
  WorkspaceAvailabilityService,
} from "@/features/reservation/backend/workspace-availability.service";
import { payableReservationFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import type {
  MeetingRoomStartTimes,
  MeetingRoomUnavailableDates,
  TableSlotsAvailability,
  WorkspaceAvailability,
  WorkspaceAvailabilityQuery,
} from "@/features/reservation/workspace-availability";
import { workspaceAvailabilityReplacementHeader } from "@/features/reservation/workspace-availability-request";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { conflictingAmbientConfig } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own } from "@/shared/rpc/preview-frontend-session.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  instantStringSchema,
  localDateTimeSchema,
  localTimeSchema,
  plainDateStringSchema,
} from "@/shared/utils/temporal";
import { previewCallerLayer } from "./preview-frontend-startup.test-utils";
import {
  publicApiPreviews,
  runInInstalledPreview,
} from "./preview-public-inventory.test-utils";

type LocalMode = "throw" | "succeed" | "real";
let localMode: LocalMode = "throw";
let coworkPassesOpen = true;
let teamTableOpen = true;

const localBuilds = {
  availabilityService: 0,
  payableCheckout: 0,
  sealedStateKeys: 0,
  database: 0,
  dotypos: 0,
  calendar: 0,
};

const resetLocalBuilds = () => {
  localBuilds.availabilityService = 0;
  localBuilds.payableCheckout = 0;
  localBuilds.sealedStateKeys = 0;
  localBuilds.database = 0;
  localBuilds.dotypos = 0;
  localBuilds.calendar = 0;
};

const localAvailabilityCalls: Array<
  Parameters<IWorkspaceAvailabilityService["getAvailability"]>[0]
> = [];
const localStartTimesCalls: Array<
  Parameters<IWorkspaceAvailabilityService["getMeetingRoomStartTimes"]>[0]
> = [];
const localTableSlotsCalls: Array<
  Parameters<IWorkspaceAvailabilityService["getTableSlots"]>[0]
> = [];
const localUnavailableDatesCalls: Array<
  Parameters<IWorkspaceAvailabilityService["getMeetingRoomUnavailableDates"]>[0]
> = [];
const localEnsureAvailableCalls: Array<
  Parameters<IWorkspaceAvailabilityService["ensureAvailable"]>[0]
> = [];
const localConfirmPayableCalls: unknown[] = [];

const resetLocalCalls = () => {
  localAvailabilityCalls.length = 0;
  localStartTimesCalls.length = 0;
  localTableSlotsCalls.length = 0;
  localUnavailableDatesCalls.length = 0;
  localEnsureAvailableCalls.length = 0;
  localConfirmPayableCalls.length = 0;
};

const localAvailabilityAnswer = (
  query: WorkspaceAvailabilityQuery
): WorkspaceAvailability => ({
  ...(query.kind === "cowork" && query.date && { date: query.date }),
  from: query.from,
  to: query.to,
  unavailableDates: [],
  reservedDeskWorkstationRequiredDates: [],
  unavailableCoworkTiers: [],
  meetingRoomUnavailable: false,
  officeUnavailable: false,
  unavailableMonitorOptions: [],
  notices: [],
});

const localStartTimesAnswer: MeetingRoomStartTimes = {
  date: plainDateStringSchema.make("2099-06-10"),
  duration: "hour:1",
  startTimes: [
    {
      startDateTime: localDateTimeSchema.make("2099-06-10T09:00"),
      startsAt: instantStringSchema.make("2099-06-10T07:00:00Z"),
      endsAt: instantStringSchema.make("2099-06-10T08:00:00Z"),
      earlySetupAvailable: true,
    },
  ],
  unavailableStartTimes: [],
};

const localTableSlotsAnswer: TableSlotsAvailability = {
  date: plainDateStringSchema.make("2099-06-10"),
  seats: 4,
  slotMinutes: 15,
  usableFrom: localTimeSchema.make("08:00"),
  usableUntil: localTimeSchema.make("17:00"),
  availableStarts: [localTimeSchema.make("09:00")],
  availableEndsByStart: [
    {
      startTime: localTimeSchema.make("09:00"),
      endTimes: [localTimeSchema.make("11:00")],
    },
  ],
};

const localUnavailableDatesAnswer: MeetingRoomUnavailableDates = {
  from: plainDateStringSchema.make("2099-06-01"),
  to: plainDateStringSchema.make("2099-06-30"),
  unavailableDates: [],
  durations: [
    { duration: "hour:1", unavailableDates: [] },
    { duration: "hour:4", unavailableDates: [] },
    { duration: "day:1", unavailableDates: [] },
  ],
};

const fakeLocalAvailabilityService: IWorkspaceAvailabilityService = {
  getAvailability: (input) => {
    localAvailabilityCalls.push(input);
    return Effect.succeed(localAvailabilityAnswer(input.query));
  },
  getMeetingRoomStartTimes: (input) => {
    localStartTimesCalls.push(input);
    return Effect.succeed(localStartTimesAnswer);
  },
  getTableSlots: (input) => {
    localTableSlotsCalls.push(input);
    return Effect.succeed(localTableSlotsAnswer);
  },
  getLiveTeamTablePlan: () => Effect.succeed(undefined),
  getMeetingRoomUnavailableDates: (input) => {
    localUnavailableDatesCalls.push(input);
    return Effect.succeed(localUnavailableDatesAnswer);
  },
  ensureAvailable: (reservation) => {
    localEnsureAvailableCalls.push(reservation);
    return Effect.void;
  },
};

const currentHold = (): PayableReservation =>
  payableReservationFixture({
    id: workspaceReservationIdSchema.make("reservation-id"),
  });

const originalDatabaseDefault = WorkspaceDatabase.Default;
const originalCalendarLive = GoogleCalendarWorkspaceLimitationsService.Live;
const originalSealedStateKeysDefault = SealedStateKeys.Default;
const originalAvailabilityServiceLive = WorkspaceAvailabilityService.Live;

WorkspaceDatabase.Default = Layer.unwrap(
  Effect.suspend(() => {
    localBuilds.database += 1;
    if (localMode === "real") return Effect.succeed(originalDatabaseDefault);
    return Effect.die(
      new Error("website database must not be built for installed preview")
    );
  })
);

GoogleCalendarWorkspaceLimitationsService.Live = Layer.unwrap(
  Effect.suspend(() => {
    localBuilds.calendar += 1;
    if (localMode === "real") return Effect.succeed(originalCalendarLive);
    return Effect.die(
      new Error("calendar service must not be built for installed preview")
    );
  })
);

const dotyposConfig = await import("@/shared/backend/config/dotypos.config");
const originalDotyposLayer = dotyposConfig.WorkspaceDotyposLayer;
mock.module("@/shared/backend/config/dotypos.config", () => ({
  ...dotyposConfig,
  WorkspaceDotyposLayer: Layer.unwrap(
    Effect.suspend(() => {
      localBuilds.dotypos += 1;
      if (localMode === "real") return Effect.succeed(originalDotyposLayer);
      return Effect.die(
        new Error("dotypos layer must not be built for installed preview")
      );
    })
  ),
}));

SealedStateKeys.Default = Layer.unwrap(
  Effect.suspend(() => {
    localBuilds.sealedStateKeys += 1;
    if (localMode === "real") {
      return Effect.succeed(originalSealedStateKeysDefault);
    }
    if (localMode === "throw") {
      return Effect.die(
        new Error("sealed state keys must not be built for installed preview")
      );
    }
    return Effect.succeed(TestSealedStateKeys);
  })
);

WorkspaceAvailabilityService.Live = Layer.unwrap(
  Effect.suspend(() => {
    localBuilds.availabilityService += 1;
    if (localMode === "real") {
      return Effect.succeed(originalAvailabilityServiceLive);
    }
    if (localMode === "throw") {
      return Effect.die(
        new Error(
          "WorkspaceAvailabilityService.Live must not be built for installed preview"
        )
      );
    }
    return Effect.succeed(
      Layer.succeed(WorkspaceAvailabilityService, fakeLocalAvailabilityService)
    );
  })
);

const payableCheckoutModule = await import(
  "@/features/checkout/backend/checkout/payable-checkout.service"
);
mock.module(
  "@/features/checkout/backend/checkout/payable-checkout.service",
  () => ({
    ...payableCheckoutModule,
    localPayableCheckout: Layer.unwrap(
      Effect.suspend(() => {
        localBuilds.payableCheckout += 1;
        if (localMode === "real") {
          return Effect.succeed(originalLocalPayableCheckout);
        }
        if (localMode === "throw") {
          return Effect.die(
            new Error(
              "localPayableCheckout must not be built for installed preview"
            )
          );
        }
        return Effect.succeed(
          PayableCheckoutMock((state) => {
            localConfirmPayableCalls.push(state);
            return Effect.succeed(currentHold());
          }).pipe(Layer.provide(TestSealedStateKeys))
        );
      })
    ),
  })
);

const passGates = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
mock.module("@/features/passes/backend/cowork-passes-release-gate", () => ({
  ...passGates,
  CoworkPassesReleaseGateForRun: Layer.unwrap(
    Effect.sync(() =>
      passGates.CoworkPassesReleaseGate.fromDecision(coworkPassesOpen)
    )
  ),
}));

const teamGate = await import(
  "@/features/team-table/backend/team-table-release-gate"
);
mock.module(
  "@/features/team-table/backend/team-table-release-gate-run",
  () => ({
    TeamTableReleaseGateForRun: Layer.unwrap(
      Effect.sync(() =>
        teamGate.TeamTableReleaseGate.fromDecision(teamTableOpen)
      )
    ),
  })
);

const {
  hostWorkspaceAvailabilityLoads,
  localAvailabilityServices,
  loadAvailability,
  loadMeetingRoomStartTimes,
  loadTableSlots,
  preloadAvailability,
  preloadPageAvailability,
  WorkspaceAvailabilityLoaderLive,
} = await import(
  "@/features/reservation/backend/workspace-availability-loader"
);
const {
  isRememberedCoworkOfferAvailable,
  isRememberedMeetingRoomReservationAvailable,
} = await import(
  "@/features/reservation/backend/reservation-existing-customer.server"
);
const { GET } = await import("@/app/api/workspace/availability/route");

const replacementToken = await sealSyntheticCoworkReplacement();

const remoteAvailability = (
  query: WorkspaceAvailabilityQuery,
  overrides: Partial<WorkspaceAvailability> = {}
): WorkspaceAvailability => ({
  ...(query.kind === "cowork" && query.date && { date: query.date }),
  from: query.from,
  to: query.to,
  unavailableDates: ["2099-06-25"],
  reservedDeskWorkstationRequiredDates: [],
  unavailableCoworkTiers: [],
  meetingRoomUnavailable: false,
  officeUnavailable: false,
  unavailableMonitorOptions: [],
  notices: [],
  ...overrides,
});

const remoteStartTimes: MeetingRoomStartTimes = {
  date: plainDateStringSchema.make("2099-06-10"),
  duration: "hour:1",
  startTimes: [
    {
      startDateTime: localDateTimeSchema.make("2099-06-10T10:00"),
      startsAt: instantStringSchema.make("2099-06-10T08:00:00Z"),
      endsAt: instantStringSchema.make("2099-06-10T09:00:00Z"),
      earlySetupAvailable: false,
    },
  ],
  unavailableStartTimes: [
    {
      startDateTime: localDateTimeSchema.make("2099-06-10T09:00"),
      startsAt: instantStringSchema.make("2099-06-10T07:00:00Z"),
      endsAt: instantStringSchema.make("2099-06-10T08:00:00Z"),
    },
  ],
};

const remoteTableSlots: TableSlotsAvailability = {
  date: plainDateStringSchema.make("2099-06-10"),
  seats: 4,
  slotMinutes: 15,
  usableFrom: localTimeSchema.make("09:00"),
  usableUntil: localTimeSchema.make("18:00"),
  availableStarts: [localTimeSchema.make("10:15")],
  availableEndsByStart: [
    {
      startTime: localTimeSchema.make("10:15"),
      endTimes: [localTimeSchema.make("12:00")],
    },
  ],
};

const remoteUnavailableDates: MeetingRoomUnavailableDates = {
  from: plainDateStringSchema.make("2099-06-01"),
  to: plainDateStringSchema.make("2099-06-30"),
  unavailableDates: [plainDateStringSchema.make("2099-06-14")],
  durations: [
    {
      duration: "hour:1",
      unavailableDates: [plainDateStringSchema.make("2099-06-14")],
    },
  ],
};

const malformedRpcs = RpcGroup.make(
  Rpc.make("ReservationAvailability.query", {
    payload: Schema.Unknown,
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: ReservationAvailabilityUnavailable,
  }),
  Rpc.make("ReservationAvailability.meetingStartTimes", {
    payload: Schema.Unknown,
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: ReservationAvailabilityUnavailable,
  }),
  Rpc.make("ReservationAvailability.tableSlots", {
    payload: Schema.Unknown,
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: ReservationAvailabilityUnavailable,
  })
).middleware(CallerContext);

const open = publicApiPreviews();
const openAvailabilityPreview = async (options?: {
  readonly unavailable?: boolean;
  readonly malformed?: boolean;
  readonly rejectReason?:
    | "invalid"
    | "team-table-closed"
    | "replacement-lookup-unavailable";
  readonly availabilityOverrides?: Partial<WorkspaceAvailability>;
}) => {
  const received: Array<{
    readonly method: string;
    readonly payload: unknown;
  }> = [];
  const unusedHandler = () => Effect.die("unexpected rpc method");

  const api = await open(
    own,
    options?.malformed
      ? (path) =>
          RpcServer.layerHttp({
            group: malformedRpcs,
            path,
            protocol: "http",
            disableFatalDefects: true,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                previewCallerLayer,
                malformedRpcs.toLayer({
                  "ReservationAvailability.query": (payload) => {
                    received.push({
                      method: "ReservationAvailability.query",
                      payload,
                    });
                    return Effect.succeed({ invalidShape: "corrupt" });
                  },
                  "ReservationAvailability.meetingStartTimes": (payload) => {
                    received.push({
                      method: "ReservationAvailability.meetingStartTimes",
                      payload,
                    });
                    return Effect.succeed({ invalidShape: "corrupt" });
                  },
                  "ReservationAvailability.tableSlots": (payload) => {
                    received.push({
                      method: "ReservationAvailability.tableSlots",
                      payload,
                    });
                    return Effect.succeed({ invalidShape: "corrupt" });
                  },
                }),
                WorkspaceRpcSerialization
              )
            )
          )
      : (path) =>
          RpcServer.layerHttp({
            group: ReservationAvailabilityRpcs,
            path,
            protocol: "http",
            disableFatalDefects: true,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                previewCallerLayer,
                ReservationAvailabilityRpcs.toLayer({
                  "ReservationAvailability.query": (payload) => {
                    received.push({
                      method: "ReservationAvailability.query",
                      payload,
                    });
                    if (options?.unavailable) {
                      return Effect.fail(
                        new ReservationAvailabilityUnavailable()
                      );
                    }
                    if (options?.rejectReason) {
                      return Effect.fail(
                        new ReservationAvailabilityQueryRejected({
                          reason: options.rejectReason,
                        })
                      );
                    }
                    return Effect.succeed(
                      remoteAvailability(
                        payload.query,
                        options?.availabilityOverrides
                      )
                    );
                  },
                  "ReservationAvailability.meetingStartTimes": (payload) => {
                    received.push({
                      method: "ReservationAvailability.meetingStartTimes",
                      payload,
                    });
                    if (options?.unavailable) {
                      return Effect.fail(
                        new ReservationAvailabilityUnavailable()
                      );
                    }
                    if (options?.rejectReason) {
                      return Effect.fail(
                        new ReservationAvailabilityQueryRejected({
                          reason: options.rejectReason,
                        })
                      );
                    }
                    return Effect.succeed(remoteStartTimes);
                  },
                  "ReservationAvailability.tableSlots": (payload) => {
                    received.push({
                      method: "ReservationAvailability.tableSlots",
                      payload,
                    });
                    if (options?.unavailable) {
                      return Effect.fail(
                        new ReservationAvailabilityUnavailable()
                      );
                    }
                    if (options?.rejectReason) {
                      return Effect.fail(
                        new ReservationAvailabilityQueryRejected({
                          reason: options.rejectReason,
                        })
                      );
                    }
                    return Effect.succeed(remoteTableSlots);
                  },
                  "ReservationAvailability.meetingDates": (payload) => {
                    received.push({
                      method: "ReservationAvailability.meetingDates",
                      payload,
                    });
                    if (options?.unavailable) {
                      return Effect.fail(
                        new ReservationAvailabilityUnavailable()
                      );
                    }
                    if (options?.rejectReason) {
                      return Effect.fail(
                        new ReservationAvailabilityQueryRejected({
                          reason: options.rejectReason,
                        })
                      );
                    }
                    return Effect.succeed(remoteUnavailableDates);
                  },
                  "ReservationAvailability.tables": unusedHandler,
                  "ReservationAvailability.activeReservations": unusedHandler,
                  "ReservationAvailability.calendarLimitations": unusedHandler,
                  "ReservationAvailability.officeSeatCapacity": unusedHandler,
                  "ReservationAvailability.faqOccupancy": unusedHandler,
                }),
                WorkspaceRpcSerialization
              )
            )
          )
  );
  return { ...api, received };
};
const expectNoLocalBuilds = () => {
  expect(localBuilds).toEqual({
    availabilityService: 0,
    payableCheckout: 0,
    sealedStateKeys: 0,
    database: 0,
    dotypos: 0,
    calendar: 0,
  });
};

beforeEach(() => {
  localMode = "throw";
  coworkPassesOpen = true;
  teamTableOpen = true;
  resetLocalBuilds();
  resetLocalCalls();
});

afterAll(() => {
  WorkspaceDatabase.Default = originalDatabaseDefault;
  GoogleCalendarWorkspaceLimitationsService.Live = originalCalendarLive;
  SealedStateKeys.Default = originalSealedStateKeysDefault;
  WorkspaceAvailabilityService.Live = originalAvailabilityServiceLive;
});

const coworkQuery = {
  kind: "cowork",
  from: "2099-06-20",
  to: "2099-06-20",
  date: "2099-06-20",
  entryTier: "open-space",
} satisfies WorkspaceAvailabilityQuery;

const officeQuery = {
  kind: "office",
  from: "2099-06-20",
  to: "2099-07-20",
} satisfies WorkspaceAvailabilityQuery;

describe("installed preview website availability", () => {
  test("GET /api/workspace/availability serves reservation, meeting-room start times, and table slots from paired preview API without local services", async () => {
    coworkPassesOpen = true;
    teamTableOpen = false;
    const preview = await openAvailabilityPreview();

    const reservationResponse = await runInInstalledPreview(
      preview,
      "/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20&date=2099-06-20&entryTier=open-space",
      () =>
        GET(
          new Request(
            `${preview.origin}/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20&date=2099-06-20&entryTier=open-space`,
            {
              headers: {
                [workspaceAvailabilityReplacementHeader]: replacementToken,
              },
            }
          )
        )
    );
    expect(reservationResponse.status).toBe(200);
    expect(reservationResponse.headers.get("Cache-Control")).toBe(
      "private, no-store"
    );
    await expect(reservationResponse.json()).resolves.toEqual(
      remoteAvailability(coworkQuery)
    );

    const startTimesResponse = await runInInstalledPreview(
      preview,
      "/api/workspace/availability?kind=meeting-room&mode=start-times&date=2099-06-10&duration=hour:1",
      () =>
        GET(
          new Request(
            `${preview.origin}/api/workspace/availability?kind=meeting-room&mode=start-times&date=2099-06-10&duration=hour:1`,
            {
              headers: {
                [workspaceAvailabilityReplacementHeader]: replacementToken,
              },
            }
          )
        )
    );
    expect(startTimesResponse.status).toBe(200);
    await expect(startTimesResponse.json()).resolves.toEqual(remoteStartTimes);

    coworkPassesOpen = false;
    teamTableOpen = true;
    const tableSlotsResponse = await runInInstalledPreview(
      preview,
      "/api/workspace/availability?kind=table&mode=table-slots&date=2099-06-10&seats=4",
      () =>
        GET(
          new Request(
            `${preview.origin}/api/workspace/availability?kind=table&mode=table-slots&date=2099-06-10&seats=4`,
            {
              headers: {
                [workspaceAvailabilityReplacementHeader]: replacementToken,
              },
            }
          )
        )
    );
    expect(tableSlotsResponse.status).toBe(200);
    await expect(tableSlotsResponse.json()).resolves.toEqual(remoteTableSlots);

    expect(preview.received).toEqual([
      {
        method: "ReservationAvailability.query",
        payload: {
          coworkPasses: true,
          teamTable: false,
          query: coworkQuery,
          replacementToken,
        },
      },
      {
        method: "ReservationAvailability.meetingStartTimes",
        payload: {
          coworkPasses: true,
          teamTable: false,
          query: {
            kind: "meeting-room",
            mode: "start-times",
            date: "2099-06-10",
            duration: "hour:1",
          },
          replacementToken,
        },
      },
      {
        method: "ReservationAvailability.tableSlots",
        payload: {
          coworkPasses: false,
          teamTable: true,
          query: {
            kind: "table",
            mode: "table-slots",
            date: "2099-06-10",
            seats: 4,
          },
          replacementToken,
        },
      },
    ]);
    const rpcEnvelopes = preview.envelopes.filter(
      ({ method }) => method === "POST"
    );
    expect(rpcEnvelopes.length).toBeGreaterThanOrEqual(3);
    for (const envelope of rpcEnvelopes) {
      expect(envelope.bound).toBe(true);
      expect(envelope.privateRequest).toBe(true);
      expect(envelope.authorized).toBe(true);
    }
    expectNoLocalBuilds();
  });

  test("preloadPageAvailability serves paired preview availability with replacement lookup and zero local services", async () => {
    const preview = await openAvailabilityPreview();

    const preloaded = await runInInstalledPreview(
      preview,
      "/en-US/cowork",
      () =>
        Effect.runPromise(
          preloadPageAvailability({
            queries: [coworkQuery, officeQuery],
            replacementToken,
          }).pipe(Effect.provide(conflictingAmbientConfig))
        )
    );

    expect(preloaded).toEqual([
      {
        query: coworkQuery,
        availability: remoteAvailability(coworkQuery),
        loadedAt: expect.any(Number),
      },
      {
        query: officeQuery,
        availability: remoteAvailability(officeQuery),
        loadedAt: expect.any(Number),
      },
    ]);
    expect(preview.received).toEqual([
      {
        method: "ReservationAvailability.query",
        payload: {
          coworkPasses: true,
          teamTable: true,
          query: coworkQuery,
          requireReplacementLookup: true,
          replacementToken,
        },
      },
      {
        method: "ReservationAvailability.query",
        payload: {
          coworkPasses: true,
          teamTable: true,
          query: officeQuery,
          requireReplacementLookup: true,
          replacementToken,
        },
      },
    ]);

    const empty = await runInInstalledPreview(preview, "/en-US/cowork", () =>
      Effect.runPromise(preloadPageAvailability({ queries: [] }))
    );
    expect(empty).toEqual([]);
    expect(preview.received).toHaveLength(2);
    expectNoLocalBuilds();
  });

  test("remembered existing-customer availability checks use paired preview API without local services", async () => {
    const availablePreview = await openAvailabilityPreview({
      availabilityOverrides: { unavailableDates: [] },
    });

    const [coworkOk, meetingOk] = await runInInstalledPreview(
      availablePreview,
      "/en-US/cowork",
      () =>
        Promise.all([
          Effect.runPromise(
            isRememberedCoworkOfferAvailable({
              date: "2099-06-20",
              entryTier: "open-space",
              monitorOption: undefined,
            }).pipe(Effect.provide(conflictingAmbientConfig))
          ),
          Effect.runPromise(
            isRememberedMeetingRoomReservationAvailable({
              duration: "hour:1",
              startDateTime: "2099-06-10T09:00",
            }).pipe(Effect.provide(conflictingAmbientConfig))
          ),
        ])
    );

    expect(coworkOk).toBe(true);
    expect(meetingOk).toBe(true);
    expect(availablePreview.received).toHaveLength(2);

    const takenPreview = await openAvailabilityPreview({
      availabilityOverrides: {
        unavailableDates: [],
        meetingRoomUnavailable: true,
        unavailableMonitorOptions: ["2x27-qhd"],
      },
    });
    const [coworkTaken, meetingTaken, invalidStart] =
      await runInInstalledPreview(takenPreview, "/en-US/cowork", () =>
        Promise.all([
          Effect.runPromise(
            isRememberedCoworkOfferAvailable({
              date: "2099-06-20",
              entryTier: "reserved-desk",
              monitorOption: "2x27-qhd",
            }).pipe(Effect.provide(conflictingAmbientConfig))
          ),
          Effect.runPromise(
            isRememberedMeetingRoomReservationAvailable({
              duration: "hour:1",
              startDateTime: "2099-06-10T09:00",
            }).pipe(Effect.provide(conflictingAmbientConfig))
          ),
          Effect.runPromise(
            isRememberedMeetingRoomReservationAvailable({
              duration: "hour:1",
              startDateTime: "not-a-start",
            }).pipe(Effect.provide(conflictingAmbientConfig))
          ),
        ])
      );

    expect(coworkTaken).toBe(false);
    expect(meetingTaken).toBe(false);
    expect(invalidStart).toBe(false);
    expect(takenPreview.received).toHaveLength(2);
    expectNoLocalBuilds();
  });

  test("hostWorkspaceAvailabilityLoads with WorkspaceAvailabilityLoaderLive works across all four operations on installed preview", async () => {
    const preview = await openAvailabilityPreview();

    const result = await runInInstalledPreview(preview, "/api/customer", () =>
      Effect.runPromise(
        Effect.all([
          hostWorkspaceAvailabilityLoads.availability({ query: coworkQuery }),
          hostWorkspaceAvailabilityLoads.meetingRoomStartTimes({
            query: {
              kind: "meeting-room",
              mode: "start-times",
              date: plainDateStringSchema.make("2099-06-10"),
              duration: "hour:1",
            },
          }),
          hostWorkspaceAvailabilityLoads.tableSlots({
            query: {
              kind: "table",
              mode: "table-slots",
              date: plainDateStringSchema.make("2099-06-10"),
              seats: 4,
            },
          }),
          hostWorkspaceAvailabilityLoads.meetingRoomUnavailableDates({
            query: { from: "2099-06-01", to: "2099-06-30" },
          }),
        ]).pipe(
          Effect.provide(
            WorkspaceAvailabilityLoaderLive.pipe(
              Layer.provideMerge(conflictingAmbientConfig)
            )
          )
        )
      )
    );

    expect(result).toEqual([
      remoteAvailability(coworkQuery),
      remoteStartTimes,
      remoteTableSlots,
      remoteUnavailableDates,
    ]);
    expectNoLocalBuilds();
  });

  test("fails closed on closed or stale installed preview scopes, backend errors, and malformed wire responses without local fallback", async () => {
    const preview = await openAvailabilityPreview();
    let lateRoute: Promise<Response> | undefined;
    let lateLoader: Promise<unknown> | undefined;

    await runInInstalledPreview(
      preview,
      "/api/workspace/availability?kind=cowork",
      async () => {
        await preview.close();

        const closedRoute = await GET(
          new Request(
            `${preview.origin}/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20`
          )
        );
        expect(closedRoute.status).toBe(500);

        const closedPreload = await Effect.runPromise(
          preloadPageAvailability({ queries: [coworkQuery] })
        );
        expect(closedPreload).toEqual([]);

        const closedRemembered = await Effect.runPromise(
          isRememberedCoworkOfferAvailable({
            date: "2099-06-20",
            entryTier: "open-space",
            monitorOption: undefined,
          })
        );
        expect(closedRemembered).toBe(false);

        const closedExit = await Effect.runPromise(
          loadAvailability({ query: coworkQuery }).pipe(
            Effect.provide(WorkspaceAvailabilityLoaderLive),
            Effect.result
          )
        );
        expect(closedExit).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "PreviewBackendUnavailable",
            reason: "authorization",
          },
        });

        // Invalid query still returns 400 without touching transport or local services.
        const invalidRoute = await GET(
          new Request(
            `${preview.origin}/api/workspace/availability?kind=table&mode=table-slots&date=not-a-date&seats=4`
          )
        );
        expect(invalidRoute.status).toBe(400);

        const release = Promise.withResolvers<void>();
        lateRoute = release.promise.then(() =>
          GET(
            new Request(
              `${preview.origin}/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20`
            )
          )
        );
        lateLoader = release.promise.then(() =>
          Effect.runPromise(
            loadTableSlots({
              query: {
                kind: "table",
                mode: "table-slots",
                date: plainDateStringSchema.make("2099-06-10"),
                seats: 4,
              },
            }).pipe(
              Effect.provide(WorkspaceAvailabilityLoaderLive),
              Effect.result
            )
          )
        );
        queueMicrotask(() => release.resolve());
      }
    );

    expect((await lateRoute)?.status).toBe(500);
    expect(await lateLoader).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    });
    expect(preview.received).toEqual([]);
    expectNoLocalBuilds();

    const closedTablePreview = await openAvailabilityPreview({
      rejectReason: "team-table-closed",
    });
    const closedTableRes = await runInInstalledPreview(
      closedTablePreview,
      "/api/workspace/availability?kind=table&mode=table-slots&date=2099-06-10&seats=4",
      () =>
        GET(
          new Request(
            `${closedTablePreview.origin}/api/workspace/availability?kind=table&mode=table-slots&date=2099-06-10&seats=4`
          )
        )
    );
    expect(closedTableRes.status).toBe(404);

    const invalidBackendPreview = await openAvailabilityPreview({
      rejectReason: "invalid",
    });
    const invalidBackendRes = await runInInstalledPreview(
      invalidBackendPreview,
      "/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20",
      () =>
        GET(
          new Request(
            `${invalidBackendPreview.origin}/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20`
          )
        )
    );
    expect(invalidBackendRes.status).toBe(400);

    const unavailablePreview = await openAvailabilityPreview({
      unavailable: true,
    });
    const unavailableRes = await runInInstalledPreview(
      unavailablePreview,
      "/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20",
      () =>
        GET(
          new Request(
            `${unavailablePreview.origin}/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20`
          )
        )
    );
    expect(unavailableRes.status).toBe(500);

    const malformedPreview = await openAvailabilityPreview({ malformed: true });
    const malformedRes = await runInInstalledPreview(
      malformedPreview,
      "/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20",
      () =>
        GET(
          new Request(
            `${malformedPreview.origin}/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20`
          )
        )
    );
    expect(malformedRes.status).toBe(500);

    const replacementFailedPreloadPreview = await openAvailabilityPreview({
      rejectReason: "replacement-lookup-unavailable",
    });
    const omittedPreload = await runInInstalledPreview(
      replacementFailedPreloadPreview,
      "/en-US/cowork",
      () =>
        Effect.runPromise(
          preloadPageAvailability({
            queries: [coworkQuery],
            replacementToken,
          })
        )
    );
    expect(omittedPreload).toEqual([]);
    expectNoLocalBuilds();
  });

  test("preserves ordinary local behavior, replacement exclusion, and direct customer-API service access outside installed preview", async () => {
    localMode = "succeed";
    const localConfig = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({
        VERCEL_ENV: "development",
        WORKSPACE_RESERVATION_READS_TRANSPORT: "local",
      })
    );

    const loaded = await Effect.runPromise(
      Effect.all([
        loadAvailability({ query: coworkQuery, replacementToken }),
        loadMeetingRoomStartTimes({
          query: {
            kind: "meeting-room",
            mode: "start-times",
            date: plainDateStringSchema.make("2099-06-10"),
            duration: "hour:1",
          },
        }),
        loadTableSlots({
          query: {
            kind: "table",
            mode: "table-slots",
            date: plainDateStringSchema.make("2099-06-10"),
            seats: 4,
          },
        }),
        hostWorkspaceAvailabilityLoads.meetingRoomUnavailableDates({
          query: { from: "2099-06-01", to: "2099-06-30" },
        }),
        preloadAvailability({ queries: [coworkQuery], replacementToken }),
        Effect.flatMap(WorkspaceAvailabilityService, (service) =>
          service.ensureAvailable({
            kind: "cowork",
            date: "2099-06-20",
            entryTier: "open-space",
          })
        ),
      ]).pipe(
        Effect.provide(
          Layer.merge(
            WorkspaceAvailabilityLoaderLive,
            localAvailabilityServices
          ).pipe(Layer.provideMerge(localConfig))
        )
      )
    );

    expect(loaded[0]).toEqual(localAvailabilityAnswer(coworkQuery));
    expect(loaded[1]).toEqual(localStartTimesAnswer);
    expect(loaded[2]).toEqual(localTableSlotsAnswer);
    expect(loaded[3]).toEqual(localUnavailableDatesAnswer);
    expect(loaded[4]).toEqual([
      {
        query: coworkQuery,
        availability: localAvailabilityAnswer(coworkQuery),
        loadedAt: expect.any(Number),
      },
    ]);
    expect(localAvailabilityCalls).toEqual([
      {
        query: coworkQuery,
        occupancyExclusion: {
          dotyposReservationId: DotyposReservationIdSchema.make(
            "dotypos-reservation-1"
          ),
        },
      },
      {
        query: coworkQuery,
        occupancyExclusion: {
          dotyposReservationId: DotyposReservationIdSchema.make(
            "dotypos-reservation-1"
          ),
        },
      },
    ]);
    expect(localEnsureAvailableCalls).toEqual([
      { kind: "cowork", date: "2099-06-20", entryTier: "open-space" },
    ]);
    expect(localBuilds.availabilityService).toBe(1);
    expect(localBuilds.payableCheckout).toBe(1);
    expect(localBuilds.sealedStateKeys).toBe(1);

    const routeRes = await GET(
      new Request(
        "https://deskohub.test/api/workspace/availability?kind=cowork&from=2099-06-20&to=2099-06-20&date=2099-06-20&entryTier=open-space",
        {
          headers: {
            [workspaceAvailabilityReplacementHeader]: replacementToken,
          },
        }
      )
    );
    expect(routeRes.status).toBe(200);
    await expect(routeRes.json()).resolves.toEqual(
      localAvailabilityAnswer(coworkQuery)
    );

    const remembered = await Effect.runPromise(
      isRememberedCoworkOfferAvailable({
        date: "2099-06-20",
        entryTier: "open-space",
        monitorOption: undefined,
      }).pipe(Effect.provide(localConfig))
    );
    expect(remembered).toBe(true);

    // Local loads without a replacement token build only WorkspaceAvailabilityService.Live.
    resetLocalBuilds();
    const withoutReplacement = await Effect.runPromise(
      loadAvailability({ query: coworkQuery, replacementToken: "   " }).pipe(
        Effect.provide(
          WorkspaceAvailabilityLoaderLive.pipe(Layer.provideMerge(localConfig))
        )
      )
    );
    expect(withoutReplacement).toEqual(localAvailabilityAnswer(coworkQuery));
    expect(localBuilds.availabilityService).toBe(1);
    expect(localBuilds.payableCheckout).toBe(1);
    expect(localBuilds.sealedStateKeys).toBe(1);
  });

  test("real unmocked local layers succeed on installed preview with empty credentials and fail when forced local", async () => {
    localMode = "real";
    const emptyEnvConfig = ConfigProvider.layer(
      ConfigProvider.fromEnvRecord({})
    );
    const preview = await openAvailabilityPreview({
      availabilityOverrides: { unavailableDates: [] },
    });

    const installed = await runInInstalledPreview(
      preview,
      "/api/workspace/availability?kind=cowork",
      () =>
        Effect.runPromise(
          Effect.all([
            loadAvailability({ query: coworkQuery, replacementToken }),
            loadMeetingRoomStartTimes({
              query: {
                kind: "meeting-room",
                mode: "start-times",
                date: plainDateStringSchema.make("2099-06-10"),
                duration: "hour:1",
              },
            }),
            loadTableSlots({
              query: {
                kind: "table",
                mode: "table-slots",
                date: plainDateStringSchema.make("2099-06-10"),
                seats: 4,
              },
            }),
            preloadPageAvailability({ queries: [coworkQuery] }),
            isRememberedCoworkOfferAvailable({
              date: "2099-06-20",
              entryTier: "open-space",
              monitorOption: undefined,
            }),
          ]).pipe(
            Effect.provide(
              WorkspaceAvailabilityLoaderLive.pipe(
                Layer.provideMerge(emptyEnvConfig)
              )
            )
          )
        )
    );

    expect(installed[0]).toEqual(
      remoteAvailability(coworkQuery, { unavailableDates: [] })
    );
    expect(installed[1]).toEqual(remoteStartTimes);
    expect(installed[2]).toEqual(remoteTableSlots);
    expect(installed[3]).toHaveLength(1);
    expect(installed[4]).toBe(true);
    expectNoLocalBuilds();

    // Outside installed preview, local mode attempts the real local layers and fails without credentials.
    const localMissingCreds = await Effect.runPromise(
      loadAvailability({ query: coworkQuery }).pipe(
        Effect.provide(
          WorkspaceAvailabilityLoaderLive.pipe(
            Layer.provideMerge(emptyEnvConfig)
          )
        ),
        Effect.exit
      )
    );
    expect(localMissingCreds._tag).toBe("Failure");
    expect(localBuilds.availabilityService).toBe(1);
    expect(localBuilds.payableCheckout).toBe(1);
    expect(localBuilds.sealedStateKeys).toBe(1);
  });
});
