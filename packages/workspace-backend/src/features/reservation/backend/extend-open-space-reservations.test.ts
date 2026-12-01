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
import { ReservationAccessService } from "../../reservation-access/backend/reservation-access.service";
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
      dotyposReservationId: nextDotyposId,
      passDayTableId,
    }) =>
      Effect.sync(() => {
        const target = rows.find((row) => row.id === targetId);
        if (target) {
          target.dotyposReservationId = nextDotyposId;
          if (passDayTableId !== undefined) {
            target.passDayTableId = passDayTableId;
          }
        }
      }),
  });

  const accessLayer = Layer.mock(ReservationAccessService, {
    loadGrant: (targetId) => Effect.succeed(grants.get(targetId) ?? null),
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

  const run = (apply: boolean) =>
    Effect.runPromise(
      extendOpenSpaceReservations({ apply, fromDate: "2026-12-01" }).pipe(
        Effect.provide(Layer.mergeAll(storeLayer, dotypos.layer, accessLayer))
      )
    );

  return { run, dotypos, rows, reissued };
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
});
