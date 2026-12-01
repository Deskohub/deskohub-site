import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  type DotyposOperation,
  type DotyposReservation,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  type DotyposTable,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { AlgoPinSchema } from "@deskohub/igloohome";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type ReservationAccessGrant,
  reservationAccessGrantIdSchema,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import {
  ReservationAccessIssuanceError,
  ReservationAccessService,
} from "../../reservation-access/backend/reservation-access.service";
import {
  extendOpenSpaceReservations,
  type OpenSpaceExtensionRow,
  OpenSpaceExtensionStore,
} from "./extend-open-space-reservations";

const pragueIso = (localDateTime: string) =>
  Temporal.PlainDateTime.from(localDateTime)
    .toZonedDateTime("Europe/Prague")
    .toInstant()
    .toString();

const reservationId = (id: string) => workspaceReservationIdSchema.make(id);
const dotyposReservationId = (id: string) =>
  DotyposReservationIdSchema.make(id);
const dotyposCustomerId = (id: string) => DotyposCustomerIdSchema.make(id);
const dotyposTableId = (id: string) => DotyposTableIdSchema.make(id);

const makeTable = (id: string, tags: string[], seats = 1): DotyposTable =>
  Schema.decodeSync(DotyposTableSchema)({
    _cloudId: "cloud-1",
    id,
    name: `Table ${id}`,
    seats: String(seats),
    display: true,
    enabled: true,
    tags,
  });

const makeDotyposReservation = (input: {
  id: string;
  tableId: string;
  customerId?: string;
  startLocal: string;
  endLocal: string;
  status?: "NEW" | "CONFIRMED" | "CANCELLED";
  seats?: number;
  note?: string;
}): DotyposReservation =>
  Schema.decodeSync(DotyposReservationSchema)({
    id: input.id,
    _cloudId: "cloud-1",
    _branchId: "branch-1",
    _customerId: input.customerId ?? "cust-1",
    _tableId: input.tableId,
    startDate: pragueIso(input.startLocal),
    endDate: pragueIso(input.endLocal),
    seats: String(input.seats ?? 1),
    status: input.status ?? "CONFIRMED",
    note: input.note ?? "order",
  });

const makeHarness = (input: {
  rows: OpenSpaceExtensionRow[];
  tables: DotyposTable[];
  reservations: DotyposReservation[];
  grants?: Map<WorkspaceReservationId, ReservationAccessGrant>;
  /** Fails the Dotypos operation's first call with an unavailable error. */
  failOnce?: DotyposOperation;
  /** The Prague wall-clock time the run starts at. */
  nowLocal?: string;
  /** Moves the row to another booking before the re-seat's guarded update. */
  moveRowBeforeUpdate?: boolean;
  failLoadGrant?: boolean;
}) => {
  const rows: Array<{
    id: WorkspaceReservationId;
    passId: string | null;
    serviceDate: string | null;
    passDayTableId: OpenSpaceExtensionRow["passDayTableId"];
    dotyposCustomerId: OpenSpaceExtensionRow["dotyposCustomerId"];
    dotyposReservationId: OpenSpaceExtensionRow["dotyposReservationId"];
  }> = input.rows.map((row) => ({ ...row }));
  let failurePending = input.failOnce !== undefined;
  const dotypos = makeInMemoryDotypos(
    { tables: input.tables, reservations: input.reservations },
    {
      onRequest: ({ operation }) => {
        if (!failurePending || operation !== input.failOnce) {
          return Effect.void;
        }
        failurePending = false;
        return Effect.fail(
          new DotyposUnavailable({ operation, reason: "transport" })
        );
      },
    }
  );
  const grants = new Map(input.grants ?? []);
  const reissued: Array<{
    reservationId: WorkspaceReservationId;
    reservedFrom: string;
    reservedUntil: string;
  }> = [];

  const storeLayer = Layer.succeed(OpenSpaceExtensionStore, {
    selectConfirmedOpenSpaceReservations: () => Effect.succeed(rows),
    updateReseatedReservation: ({
      reservationId: targetId,
      previousDotyposReservationId,
      dotyposReservationId: nextDotyposId,
      passDayTableId,
    }) =>
      Effect.sync(() => {
        const target = rows.find((row) => row.id === targetId);
        if (target && input.moveRowBeforeUpdate) {
          target.dotyposReservationId = dotyposReservationId("dot-elsewhere");
        }
        if (target?.dotyposReservationId !== previousDotyposReservationId) {
          return false;
        }
        target.dotyposReservationId = nextDotyposId;
        if (passDayTableId !== undefined) {
          target.passDayTableId = passDayTableId;
        }
        return true;
      }),
  });

  const accessLayer = Layer.mock(ReservationAccessService, {
    loadGrant: (targetId) =>
      input.failLoadGrant
        ? Effect.fail(
            new ReservationAccessIssuanceError({
              reservationId: targetId,
              outcome: "uncertain",
              message: "grant store unavailable",
            })
          )
        : Effect.succeed(grants.get(targetId) ?? null),
    issueForReservation: (req) =>
      Effect.sync(() => {
        reissued.push({
          reservationId: req.reservationId,
          reservedFrom: req.reservedFrom.toString(),
          reservedUntil: req.reservedUntil.toString(),
        });
        const existing = grants.get(req.reservationId);
        if (existing) {
          grants.set(req.reservationId, {
            ...existing,
            accessStartsAt: req.reservedFrom,
            accessEndsAt: req.reservedUntil,
          });
        }
        return {
          grantId: reservationAccessGrantIdSchema.make(
            `grant-${req.reservationId}`
          ),
          accessCode: AlgoPinSchema.make("1".repeat(7)),
          accessStartsAt: req.reservedFrom,
          accessEndsAt: req.reservedUntil,
        };
      }),
  });

  const lockedDates: string[] = [];
  const lockLayer = Layer.succeed(WorkspaceDatabaseAdvisoryLock, {
    withTransactionPermit: (effect) => effect,
    withLock: (key, effect) => {
      lockedDates.push(String(key[1]));
      return effect;
    },
    withLocks: (keys, effect) => {
      lockedDates.push(...keys.map((key) => String(key[1])));
      return effect;
    },
  });

  const run = (apply: boolean, fromDate = "2026-12-01") =>
    Effect.runPromise(
      TestClock.setTime(
        Temporal.Instant.from(pragueIso(input.nowLocal ?? "2026-12-01T08:00"))
          .epochMilliseconds
      ).pipe(
        Effect.andThen(extendOpenSpaceReservations({ apply, fromDate })),
        Effect.provide(
          Layer.mergeAll(
            storeLayer,
            dotypos.layer,
            accessLayer,
            lockLayer,
            TestClock.layer()
          )
        )
      )
    );

  return { run, dotypos, rows, reissued, lockedDates };
};

const makeIssuedGrant = (
  targetId: WorkspaceReservationId,
  startLocal: string,
  endLocal: string
): ReservationAccessGrant => {
  const startsAt = Temporal.Instant.from(pragueIso(startLocal));
  const endsAt = Temporal.Instant.from(pragueIso(endLocal));
  return {
    id: reservationAccessGrantIdSchema.make(`grant-${targetId}`),
    reservationId: targetId,
    provider: "igloohome",
    credentialType: "algo-pin",
    deviceId: "lock-1",
    state: "issued",
    providerCredentialId: "cred-1",
    accessName: `Deskohub grant-${targetId}`,
    scheduledAccessStartsAt: startsAt,
    accessStartsAt: startsAt,
    accessEndsAt: endsAt,
    provisioningStartedAt: null,
    issuedAt: startsAt,
    failedAt: null,
    failureCode: null,
    createdAt: startsAt,
    updatedAt: startsAt,
  };
};

describe("extendOpenSpaceReservations", () => {
  test("dry-run reports planned in-place extension and PIN reissue without mutating state", async () => {
    const resId = reservationId("res-1");
    const harness = makeHarness({
      rows: [
        {
          id: resId,
          passId: null,
          serviceDate: null,
          passDayTableId: null,
          dotyposCustomerId: dotyposCustomerId("cust-1"),
          dotyposReservationId: dotyposReservationId("dot-1"),
        },
      ],
      tables: [makeTable("t-1", ["cowork:open-space"], 2)],
      reservations: [
        makeDotyposReservation({
          id: "dot-1",
          tableId: "t-1",
          startLocal: "2026-12-02T00:00",
          endLocal: "2026-12-02T17:00",
        }),
      ],
      grants: new Map([
        [resId, makeIssuedGrant(resId, "2026-12-02T00:00", "2026-12-02T17:00")],
      ]),
    });

    const dryRun = await harness.run(false);
    expect(dryRun.inspectedCount).toBe(1);
    expect(dryRun.items[0]).toMatchObject({
      reservationId: resId,
      date: "2026-12-02",
      outcome: "would-extend-in-place",
      pinNeedsReissue: true,
      pinReissued: false,
    });
    expect(harness.reissued).toHaveLength(0);
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-1"))?.endDate
    ).toBe(pragueIso("2026-12-02T17:00"));
  });

  test("extends in place, reissues PIN, and is idempotent on second run", async () => {
    const resId = reservationId("res-1");
    const harness = makeHarness({
      rows: [
        {
          id: resId,
          passId: null,
          serviceDate: null,
          passDayTableId: null,
          dotyposCustomerId: dotyposCustomerId("cust-1"),
          dotyposReservationId: dotyposReservationId("dot-1"),
        },
      ],
      tables: [makeTable("t-1", ["cowork:open-space"], 2)],
      reservations: [
        makeDotyposReservation({
          id: "dot-1",
          tableId: "t-1",
          startLocal: "2026-12-02T00:00",
          endLocal: "2026-12-02T17:00",
        }),
      ],
      grants: new Map([
        [resId, makeIssuedGrant(resId, "2026-12-02T00:00", "2026-12-02T17:00")],
      ]),
    });

    const first = await harness.run(true);
    expect(first.items[0]).toMatchObject({
      reservationId: resId,
      outcome: "extended-in-place",
      pinReissued: true,
    });
    const updatedEndDate = harness.dotypos.reservations.get(
      dotyposReservationId("dot-1")
    )?.endDate;
    expect(
      updatedEndDate ? Temporal.Instant.from(updatedEndDate).toString() : ""
    ).toBe(pragueIso("2026-12-03T00:00"));
    expect(harness.reissued).toHaveLength(1);
    expect(harness.reissued[0]?.reservedUntil).toBe(
      pragueIso("2026-12-03T00:00")
    );

    const second = await harness.run(true);
    expect(second.items[0]).toMatchObject({
      reservationId: resId,
      outcome: "already-extended",
    });
    expect(harness.reissued).toHaveLength(1);
  });

  test("re-seats onto another free Open Space table when the current table has a post-17:00 conflict", async () => {
    const resId = reservationId("res-pass");
    const harness = makeHarness({
      rows: [
        {
          id: resId,
          passId: "pass-1",
          serviceDate: "2026-12-03",
          passDayTableId: dotyposTableId("t-1"),
          dotyposCustomerId: dotyposCustomerId("cust-1"),
          dotyposReservationId: dotyposReservationId("dot-1"),
        },
      ],
      tables: [
        makeTable("t-1", ["cowork:open-space"], 1),
        makeTable("t-2", ["cowork:open-space"], 1),
      ],
      reservations: [
        makeDotyposReservation({
          id: "dot-1",
          tableId: "t-1",
          startLocal: "2026-12-03T00:00",
          endLocal: "2026-12-03T17:00",
        }),
        makeDotyposReservation({
          id: "dot-evening",
          tableId: "t-1",
          customerId: "cust-2",
          startLocal: "2026-12-03T17:00",
          endLocal: "2026-12-03T22:00",
        }),
      ],
    });

    const report = await harness.run(true);
    expect(report.items[0]).toMatchObject({
      reservationId: resId,
      outcome: "reseated-and-extended",
      fromTableId: "t-1",
      toTableId: "t-2",
    });
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-1"))?.status
    ).toBe("CANCELLED");
    expect(harness.rows[0]?.passDayTableId).toBe(dotyposTableId("t-2"));
    expect(harness.rows[0]?.dotyposReservationId).not.toBe(
      dotyposReservationId("dot-1")
    );
  });

  test("skips and reports unresolvable conflicts without aborting other bookings", async () => {
    const blockedId = reservationId("res-blocked");
    const okId = reservationId("res-ok");
    const harness = makeHarness({
      rows: [
        {
          id: blockedId,
          passId: null,
          serviceDate: null,
          passDayTableId: null,
          dotyposCustomerId: dotyposCustomerId("cust-1"),
          dotyposReservationId: dotyposReservationId("dot-blocked"),
        },
        {
          id: okId,
          passId: null,
          serviceDate: null,
          passDayTableId: null,
          dotyposCustomerId: dotyposCustomerId("cust-2"),
          dotyposReservationId: dotyposReservationId("dot-ok"),
        },
      ],
      tables: [makeTable("t-1", ["cowork:open-space"], 1)],
      reservations: [
        makeDotyposReservation({
          id: "dot-blocked",
          tableId: "t-1",
          startLocal: "2026-12-04T00:00",
          endLocal: "2026-12-04T17:00",
        }),
        makeDotyposReservation({
          id: "dot-evening",
          tableId: "t-1",
          customerId: "cust-3",
          startLocal: "2026-12-04T18:00",
          endLocal: "2026-12-04T22:00",
        }),
        makeDotyposReservation({
          id: "dot-ok",
          tableId: "t-1",
          customerId: "cust-2",
          startLocal: "2026-12-05T00:00",
          endLocal: "2026-12-05T17:00",
        }),
      ],
    });

    const report = await harness.run(true);
    expect(report.skippedConflicts).toHaveLength(1);
    expect(report.skippedConflicts[0]?.reservationId).toBe(blockedId);
    expect(
      report.items.find((item) => item.reservationId === okId)?.outcome
    ).toBe("extended-in-place");
  });

  test("leaves bookings before the from date untouched", async () => {
    const harness = makeHarness({
      rows: [
        {
          id: reservationId("res-november"),
          passId: null,
          serviceDate: null,
          passDayTableId: null,
          dotyposCustomerId: dotyposCustomerId("cust-1"),
          dotyposReservationId: dotyposReservationId("dot-november"),
        },
      ],
      tables: [makeTable("t-1", ["cowork:open-space"], 1)],
      reservations: [
        makeDotyposReservation({
          id: "dot-november",
          tableId: "t-1",
          startLocal: "2026-11-30T00:00",
          endLocal: "2026-11-30T17:00",
        }),
      ],
    });

    const report = await harness.run(true);
    expect(report.inspectedCount).toBe(0);
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-november"))
        ?.endDate
    ).toBe(pragueIso("2026-11-30T17:00"));
  });

  test("reports a failed extension and still extends the other bookings", async () => {
    const harness = makeHarness({
      rows: ["1", "2"].map((n) => ({
        id: reservationId(`res-${n}`),
        passId: null,
        serviceDate: "2026-12-03",
        passDayTableId: null,
        dotyposCustomerId: dotyposCustomerId(`cust-${n}`),
        dotyposReservationId: dotyposReservationId(`dot-${n}`),
      })),
      tables: [
        makeTable("t-1", ["cowork:open-space"], 1),
        makeTable("t-2", ["cowork:open-space"], 1),
      ],
      reservations: ["1", "2"].map((n) =>
        makeDotyposReservation({
          id: `dot-${n}`,
          tableId: `t-${n}`,
          customerId: `cust-${n}`,
          startLocal: "2026-12-03T00:00",
          endLocal: "2026-12-03T17:00",
        })
      ),
      failOnce: "updateReservation",
    });

    const report = await harness.run(true);

    expect(report.items.map(({ outcome }) => outcome).sort()).toEqual([
      "extended-in-place",
      "failed",
    ]);
    expect(
      report.items.find(({ outcome }) => outcome === "failed")
    ).toMatchObject({ failure: "DotyposUnavailable" });
  });

  test("cancels the new booking when a re-seat fails before the row moves", async () => {
    const resId = reservationId("res-pass");
    const harness = makeHarness({
      rows: [
        {
          id: resId,
          passId: "pass-1",
          serviceDate: "2026-12-03",
          passDayTableId: dotyposTableId("t-1"),
          dotyposCustomerId: dotyposCustomerId("cust-1"),
          dotyposReservationId: dotyposReservationId("dot-1"),
        },
      ],
      tables: [
        makeTable("t-1", ["cowork:open-space"], 1),
        makeTable("t-2", ["cowork:open-space"], 1),
      ],
      reservations: [
        makeDotyposReservation({
          id: "dot-1",
          tableId: "t-1",
          startLocal: "2026-12-03T00:00",
          endLocal: "2026-12-03T17:00",
        }),
        makeDotyposReservation({
          id: "dot-evening",
          tableId: "t-1",
          customerId: "cust-2",
          startLocal: "2026-12-03T17:00",
          endLocal: "2026-12-03T22:00",
        }),
      ],
      failOnce: "confirmReservation",
    });

    const report = await harness.run(true);

    expect(report.items[0]).toMatchObject({
      reservationId: resId,
      dotyposReservationId: "dot-1",
      outcome: "failed",
      failure: "DotyposUnavailable",
    });
    expect(harness.rows[0]?.dotyposReservationId).toBe(
      dotyposReservationId("dot-1")
    );
    const created = [...harness.dotypos.reservations.values()].filter(
      ({ id }) => id !== "dot-1" && id !== "dot-evening"
    );
    expect(created.map(({ status }) => status)).toEqual(["CANCELLED"]);
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-1"))?.status
    ).toBe("CONFIRMED");
  });

  const singleRow = (
    input: Partial<OpenSpaceExtensionRow> = {}
  ): OpenSpaceExtensionRow => ({
    id: reservationId("res-1"),
    passId: null,
    serviceDate: "2026-12-03",
    passDayTableId: null,
    dotyposCustomerId: dotyposCustomerId("cust-1"),
    dotyposReservationId: dotyposReservationId("dot-1"),
    ...input,
  });

  const eveningOnT1 = makeDotyposReservation({
    id: "dot-evening",
    tableId: "t-1",
    customerId: "cust-2",
    startLocal: "2026-12-03T17:00",
    endLocal: "2026-12-03T22:00",
  });

  const legacyBooking = (tableId = "t-1") =>
    makeDotyposReservation({
      id: "dot-1",
      tableId,
      startLocal: "2026-12-03T00:00",
      endLocal: "2026-12-03T17:00",
    });

  test("holds the service date's capacity lock for each applied booking", async () => {
    const harness = makeHarness({
      rows: [singleRow()],
      tables: [makeTable("t-1", ["cowork:open-space"], 1)],
      reservations: [legacyBooking()],
    });

    await harness.run(false);
    expect(harness.lockedDates).toEqual([]);

    await harness.run(true);
    expect(harness.lockedDates).toEqual(["2026-12-03"]);
  });

  test("re-seats onto an ordinary Open Space table before a Team Table", async () => {
    const harness = makeHarness({
      rows: [singleRow()],
      tables: [
        makeTable("t-1", ["cowork:open-space"], 1),
        makeTable("t-0", ["cowork:open-space", "reservation:table"], 1),
        makeTable("t-2", ["cowork:open-space"], 1),
      ],
      reservations: [legacyBooking(), eveningOnT1],
    });

    const report = await harness.run(true);

    expect(report.items[0]).toMatchObject({
      outcome: "reseated-and-extended",
      toTableId: "t-2",
    });
  });

  test("cancels the new booking when the row moved before the guarded update", async () => {
    const harness = makeHarness({
      rows: [singleRow()],
      tables: [
        makeTable("t-1", ["cowork:open-space"], 1),
        makeTable("t-2", ["cowork:open-space"], 1),
      ],
      reservations: [legacyBooking(), eveningOnT1],
      moveRowBeforeUpdate: true,
    });

    const report = await harness.run(true);

    expect(report.items[0]).toMatchObject({
      outcome: "failed",
      failure: "OpenSpaceReservationChanged",
    });
    const created = [...harness.dotypos.reservations.values()].filter(
      ({ id }) => id !== "dot-1" && id !== "dot-evening"
    );
    expect(created.map(({ status }) => status)).toEqual(["CANCELLED"]);
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-1"))?.status
    ).toBe("CONFIRMED");
  });

  test("reports the old booking as an orphan when its cancel fails after a re-seat", async () => {
    const harness = makeHarness({
      rows: [singleRow()],
      tables: [
        makeTable("t-1", ["cowork:open-space"], 1),
        makeTable("t-2", ["cowork:open-space"], 1),
      ],
      reservations: [legacyBooking(), eveningOnT1],
      failOnce: "cancelReservation",
    });

    const report = await harness.run(true);

    expect(report.items[0]).toMatchObject({
      outcome: "failed",
      failure: "DotyposUnavailable",
      orphanDotyposReservationId: "dot-1",
    });
    expect(report.items[0]?.dotyposReservationId).not.toBe("dot-1");
    expect(harness.rows[0]?.dotyposReservationId).toBe(
      report.items[0]?.dotyposReservationId
    );
  });

  test("reports a failed grant load as a failed item", async () => {
    const harness = makeHarness({
      rows: [singleRow()],
      tables: [makeTable("t-1", ["cowork:open-space"], 1)],
      reservations: [legacyBooking()],
      failLoadGrant: true,
    });

    const report = await harness.run(true);

    expect(report.items[0]).toMatchObject({
      outcome: "failed",
      failure: "ReservationAccessIssuanceError",
    });
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-1"))?.endDate
    ).toBe(pragueIso("2026-12-03T17:00"));
  });

  test("skips a booking that does not span 00:00 to 17:00", async () => {
    const harness = makeHarness({
      rows: [singleRow()],
      tables: [makeTable("t-1", ["cowork:open-space"], 1)],
      reservations: [
        makeDotyposReservation({
          id: "dot-1",
          tableId: "t-1",
          startLocal: "2026-12-03T08:00",
          endLocal: "2026-12-03T12:00",
        }),
      ],
    });

    const report = await harness.run(true);

    expect(report.items[0]?.outcome).toBe("skipped-unexpected-bounds");
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-1"))?.endDate
    ).toBe(pragueIso("2026-12-03T12:00"));
  });

  test("skips a booking whose service date has ended, even after an earlier --from", async () => {
    const harness = makeHarness({
      rows: [singleRow({ serviceDate: "2026-12-01" })],
      tables: [makeTable("t-1", ["cowork:open-space"], 1)],
      reservations: [
        makeDotyposReservation({
          id: "dot-1",
          tableId: "t-1",
          startLocal: "2026-12-01T00:00",
          endLocal: "2026-12-01T17:00",
        }),
      ],
      nowLocal: "2026-12-02T09:00",
    });

    const report = await harness.run(true, "2026-11-01");

    expect(report.items[0]?.outcome).toBe("skipped-ended");
    expect(
      harness.dotypos.reservations.get(dotyposReservationId("dot-1"))?.endDate
    ).toBe(pragueIso("2026-12-01T17:00"));
  });
});
