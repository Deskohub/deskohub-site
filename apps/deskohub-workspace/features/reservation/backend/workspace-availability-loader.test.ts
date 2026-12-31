import { DotyposReservationIdSchema } from "@deskohub/dotypos";
import { checkoutSessionIdSchema } from "@/features/checkout/checkout-identifiers";
import "@/shared/testing/workspace-test-env";
import { describe, expect, mock, test } from "bun:test";
import { DotyposUnavailable } from "@deskohub/dotypos";
import { LocalAvailability } from "@deskohub/workspace-backend/features/reservation/backend/workspace-availability-loads";
import { ReservationAvailabilityQueryRejected } from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { CheckoutUnavailableError } from "@/features/checkout/backend/checkout/checkout-unavailable";
import type { SignedPayState } from "@/features/checkout/backend/checkout/pay-state";
import { sealSyntheticCoworkReplacement } from "@/features/checkout/backend/checkout/pay-state.test-utils";
import type {
  PayableCheckoutReadError,
  PayableReservation,
} from "@/features/checkout/backend/checkout/payable-checkout.service";
import { PayableCheckoutMock } from "@/features/checkout/backend/checkout/payable-checkout.service.mock";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import type {
  WorkspaceAvailability,
  WorkspaceAvailabilityQuery,
} from "@/features/reservation/workspace-availability";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  type IWorkspaceAvailabilityService,
  WorkspaceAvailabilityService,
} from "./workspace-availability.service";
import {
  loadAvailability,
  preloadAvailability,
} from "./workspace-availability-loader";
import { payableReservationFixture } from "./workspace-reservation.test-utils";

const coworkQuery = {
  kind: "cowork",
  from: "2099-06-20",
  to: "2099-06-20",
  entryTier: "open-space",
  date: "2099-06-20",
} satisfies WorkspaceAvailabilityQuery;
const officeQuery = {
  kind: "office",
  from: "2099-06-20",
  to: "2099-07-20",
} satisfies WorkspaceAvailabilityQuery;
const failingQuery = {
  ...coworkQuery,
  entryTier: "reserved-desk",
} satisfies WorkspaceAvailabilityQuery;
const defectQuery = {
  ...coworkQuery,
  from: "2099-06-19",
} satisfies WorkspaceAvailabilityQuery;

const availabilityFor = (
  query: WorkspaceAvailabilityQuery
): WorkspaceAvailability => ({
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

const getAvailability = mock<IWorkspaceAvailabilityService["getAvailability"]>(
  (input) => {
    if (input.query === failingQuery) {
      return Effect.fail(
        new DotyposUnavailable({
          operation: "listActiveReservationsOverlapping",
          reason: "transport",
        })
      );
    }
    if (input.query === defectQuery) return Effect.die(new Error("defect"));
    return Effect.succeed(availabilityFor(input.query));
  }
);
/** The replaced Pay state's current hold, payable and not yet paid. */
const currentHold = (
  overrides: Partial<PayableReservation> = {}
): PayableReservation =>
  payableReservationFixture({
    id: workspaceReservationIdSchema.make("reservation-id"),
    ...overrides,
  });

const confirm = mock(
  (
    _state: SignedPayState
  ): Effect.Effect<
    PayableReservation,
    CheckoutUnavailableError | PayableCheckoutReadError
  > => Effect.succeed(currentHold())
);

const testLayer = Layer.mergeAll(
  Layer.mock(WorkspaceAvailabilityService, {
    getAvailability,
    ensureAvailable: () => Effect.void,
  }),
  PayableCheckoutMock(confirm).pipe(Layer.provide(TestSealedStateKeys)),
  TestSealedStateKeys
);

const run = <A, E>(effect: Effect.Effect<A, E, LocalAvailability>) => {
  getAvailability.mockClear();
  confirm.mockClear();
  return Effect.runPromise(
    effect.pipe(Effect.provide(LocalAvailability.over(testLayer)))
  );
};

const remoteAvailability = mock(
  (input: {
    readonly query: WorkspaceAvailabilityQuery;
    readonly requireReplacementLookup?: true;
    readonly replacementToken?: string;
  }): Effect.Effect<
    WorkspaceAvailability,
    ReservationAvailabilityQueryRejected
  > => Effect.succeed(availabilityFor(input.query))
);

const rpcClient = await import("@/shared/rpc/workspace-rpc-client.server");
const withWorkspaceRpcClient = mock(
  (
    _caller: Parameters<typeof rpcClient.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcClient.withWorkspaceRpcClient>[1],
    call: (client: {
      readonly reservationAvailability: typeof remoteAvailability;
    }) => unknown,
    _policy: Parameters<typeof rpcClient.withWorkspaceRpcClient>[3]
  ) => call({ reservationAvailability: remoteAvailability })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcClient,
  withWorkspaceRpcClient,
}));

const passGates = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
const teamGate = await import(
  "@/features/team-table/backend/team-table-release-gate"
);
mock.module("@/features/passes/backend/cowork-passes-release-gate", () => ({
  ...passGates,
  CoworkPassesReleaseGateForRun:
    passGates.CoworkPassesReleaseGate.fromDecision(true),
}));
mock.module(
  "@/features/team-table/backend/team-table-release-gate-run",
  () => ({
    TeamTableReleaseGateForRun:
      teamGate.TeamTableReleaseGate.fromDecision(true),
  })
);

const rpcProduction = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    WORKSPACE_RESERVATION_READS_TRANSPORT: "rpc",
    VERCEL_ENV: "production",
  })
);

const replacementToken = await sealSyntheticCoworkReplacement();

const exclusion = {
  dotyposReservationId: DotyposReservationIdSchema.make(
    "dotypos-reservation-1"
  ),
};

describe("loadAvailability", () => {
  test("excludes the verified current hold of a same-kind replacement", async () => {
    await run(loadAvailability({ query: coworkQuery, replacementToken }));

    expect(confirm.mock.calls).toEqual([
      [
        expect.objectContaining({
          orderId: workspaceReservationIdSchema.make("reservation-id"),
          checkoutSessionId: checkoutSessionIdSchema.make("session-id"),
        }),
      ],
    ]);
    expect(getAvailability.mock.calls).toEqual([
      [{ query: coworkQuery, occupancyExclusion: exclusion }],
    ]);
  });

  test.each(["not_started", "failed", "cancelled", "expired"] as const)(
    "excludes a current unpaid hold in %s payment state",
    async (paymentState) => {
      confirm.mockImplementationOnce(() =>
        Effect.succeed(currentHold({ paymentState }))
      );

      await run(loadAvailability({ query: coworkQuery, replacementToken }));

      expect(getAvailability.mock.calls).toEqual([
        [{ query: coworkQuery, occupancyExclusion: exclusion }],
      ]);
    }
  );

  test.each(["pending", "paid"] as const)(
    "excludes nothing for a current hold in %s payment state",
    async (paymentState) => {
      confirm.mockImplementationOnce(() =>
        Effect.succeed(currentHold({ paymentState }))
      );

      await run(loadAvailability({ query: coworkQuery, replacementToken }));

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(getAvailability.mock.calls).toEqual([
        [{ query: coworkQuery, occupancyExclusion: undefined }],
      ]);
    }
  );

  test("excludes nothing for a replacement whose checkout is no longer payable", async () => {
    confirm.mockImplementationOnce((state) =>
      Effect.fail(
        new CheckoutUnavailableError({
          orderId: state.orderId,
          reason: "not_current",
          restartKind: state.reservation.kind,
        })
      )
    );

    await run(loadAvailability({ query: coworkQuery, replacementToken }));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(getAvailability.mock.calls).toEqual([
      [{ query: coworkQuery, occupancyExclusion: undefined }],
    ]);
  });

  test("ignores a replacement for another reservation kind", async () => {
    await run(loadAvailability({ query: officeQuery, replacementToken }));

    expect(confirm).not.toHaveBeenCalled();
    expect(getAvailability.mock.calls).toEqual([
      [{ query: officeQuery, occupancyExclusion: undefined }],
    ]);
  });

  test("loads ordinary availability while the replacement lookup is unavailable", async () => {
    confirm.mockImplementationOnce(() =>
      Effect.fail(
        new DotyposUnavailable({
          operation: "getReservation",
          reason: "transport",
        })
      )
    );

    await run(loadAvailability({ query: coworkQuery, replacementToken }));

    expect(getAvailability.mock.calls).toEqual([
      [{ query: coworkQuery, occupancyExclusion: undefined }],
    ]);
  });

  test("ignores an unverifiable replacement token", async () => {
    await run(
      loadAvailability({ query: coworkQuery, replacementToken: "forged" })
    );

    expect(confirm).not.toHaveBeenCalled();
    expect(getAvailability.mock.calls).toEqual([
      [{ query: coworkQuery, occupancyExclusion: undefined }],
    ]);
  });
});

describe("preloadAvailability", () => {
  test("uses the RPC backend and omits a result when its replacement lookup fails", async () => {
    remoteAvailability.mockClear();
    remoteAvailability.mockImplementationOnce(() =>
      Effect.fail(
        new ReservationAvailabilityQueryRejected({
          reason: "replacement-lookup-unavailable",
        })
      )
    );
    const result = await run(
      preloadAvailability({
        queries: [coworkQuery, failingQuery],
        replacementToken,
      }).pipe(Effect.provide(rpcProduction))
    );
    expect(result).toEqual([]);
    expect(withWorkspaceRpcClient).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.any(Function),
      "availability"
    );
    expect(remoteAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        query: coworkQuery,
        replacementToken,
        requireReplacementLookup: true,
      })
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(getAvailability).not.toHaveBeenCalled();
  });

  test("verifies the replacement once and omits queries that fail", async () => {
    const before = Date.now();
    const preloaded = await run(
      preloadAvailability({
        queries: [coworkQuery, failingQuery, defectQuery],
        replacementToken,
      })
    );

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(getAvailability.mock.calls.map(([input]) => input)).toEqual([
      { query: coworkQuery, occupancyExclusion: exclusion },
      { query: failingQuery, occupancyExclusion: exclusion },
      { query: defectQuery, occupancyExclusion: exclusion },
    ]);
    expect(preloaded).toEqual([
      {
        query: coworkQuery,
        availability: availabilityFor(coworkQuery),
        loadedAt: expect.any(Number),
      },
    ]);
    expect(preloaded[0]?.loadedAt).toBeGreaterThanOrEqual(before);
  });

  test("leaves every query to the client while the replacement lookup is unavailable", async () => {
    confirm.mockImplementationOnce(() =>
      Effect.fail(
        new DotyposUnavailable({
          operation: "getReservation",
          reason: "transport",
        })
      )
    );

    const preloaded = await run(
      preloadAvailability({ queries: [coworkQuery], replacementToken })
    );

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(preloaded).toEqual([]);
    expect(getAvailability).not.toHaveBeenCalled();
  });

  test("loads ordinary availability without a replacement", async () => {
    const preloaded = await run(
      preloadAvailability({ queries: [officeQuery] })
    );

    expect(confirm).not.toHaveBeenCalled();
    expect(preloaded.map(({ query }) => query)).toEqual([officeQuery]);
  });
});
