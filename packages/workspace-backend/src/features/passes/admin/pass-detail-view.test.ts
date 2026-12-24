import { expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { legalEvidenceEventIdSchema } from "@deskohub/workspace-domain/features/checkout/legal-evidence";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { AdminPassDetail } from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { describeAdminPass } from "./pass-detail-view";
import type { AdminPassDetail as StoredPassDetail } from "./pass-reads";

const instant = (value: string) => Temporal.Instant.from(value);
const date = plainDateStringSchema.make("2026-09-10");
const tableId = DotyposTableIdSchema.make("table-synthetic");
const otherTableId = DotyposTableIdSchema.make("table-synthetic-2");
const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);
const bookingId = DotyposReservationIdSchema.make("7001");
const customerId = DotyposCustomerIdSchema.make("8001");
const attemptId = paymentAttemptIdSchema.make("attempt-synthetic");

const detail: StoredPassDetail = {
  pass: {
    id: orderIdSchema.make("00000000-0000-4000-8000-000000000001"),
    product: "unlimited",
    tier: "open-space",
    entryCount: null,
    entriesLeft: null,
    status: "active",
    validFrom: date,
    validUntil: plainDateStringSchema.make("2026-10-10"),
    accessEndsOn: null,
    day: 1,
    complimentary: false,
    claimed: true,
    holder: { customerId: null, name: null, email: null, deleted: false },
    buyer: null,
    paid: { value: 125_000, exponent: 2, currency: "CZK" },
  },
  storedStatus: "active",
  today: date,
  accessEndsOn: null,
  paymentState: "paid",
  fulfillmentState: "fulfilled",
  activePaymentAttemptId: attemptId,
  createdAt: instant("2026-09-09T08:00:00Z"),
  paidAt: null,
  coffee: true,
  monitor: "2x27-qhd",
  attempts: [
    {
      id: attemptId,
      state: "paid",
      provider: "nexi",
      providerOrderId: "order-synthetic",
      refundState: "not_required",
      refundTargetValue: null,
      refundedAmountValue: null,
      refundedAt: null,
      value: 125_000,
      exponent: 2,
      currency: "CZK",
      createdAt: instant("2026-09-09T08:01:00.5Z"),
      unsettledProblem: null,
    },
  ],
  consent: [
    {
      id: legalEvidenceEventIdSchema.make("evidence-synthetic"),
      documentKey: "terms",
      documentPath: "/terms",
      accepted: true,
      acceptedAt: instant("2026-09-09T08:00:30Z"),
      acknowledgements: { unlimitedPassEarlyStartRequested: true },
    },
  ],
  withdrawal: {
    submittedAt: instant("2026-09-12T10:00:00Z"),
    cancelledAt: null,
    value: 0,
    currency: "CZK",
    exponent: 2,
  },
  claims: [],
  days: [
    {
      id: reservationId,
      date,
      passDayTableId: tableId,
      dotyposReservationId: bookingId,
      dotyposCustomerId: customerId,
      accessIssued: true,
      status: "confirmed",
    },
  ],
  moves: [
    {
      id: "move-synthetic",
      date,
      sourceTableId: tableId,
      targetTableId: otherTableId,
      requestedAt: instant("2026-09-10T07:00:00Z"),
      attachedAt: instant("2026-09-10T07:00:05Z"),
      ambiguousAt: null,
      settledAt: null,
    },
  ],
};

const memberBooking: typeof DotyposReservationSchema.Encoded = {
  _branchId: "branch-synthetic",
  _cloudId: "cloud-synthetic",
  seats: "1",
  status: "CONFIRMED",
  flags: "0",
  id: bookingId,
  _customerId: customerId,
  _tableId: tableId,
  startDate: "2026-09-10T00:00:00+02:00",
  endDate: "2026-09-10T23:59:00+02:00",
};

const dotyposWith = (
  names: Readonly<Record<string, string>>,
  bookings:
    | readonly (typeof DotyposReservationSchema.Encoded)[]
    | "unreadable" = [memberBooking]
) => {
  const reads: string[] = [];
  const layer = Layer.mock(DotyposService)({
    getTables: () =>
      Effect.sync(() => {
        reads.push("tables");
        return Object.entries(names).map(([id, name]) =>
          Schema.decodeUnknownSync(DotyposTableSchema)({
            id,
            name,
            _cloudId: "cloud-synthetic",
          })
        );
      }),
    getReservationsByIds: (ids) => {
      reads.push("bookings");
      return bookings === "unreadable"
        ? Effect.fail(
            new DotyposUnavailable({
              operation: "getReservationsByIds",
              reason: "transport",
            })
          )
        : Effect.succeed(
            new Map(
              bookings
                .map((booking) =>
                  Schema.decodeUnknownSync(DotyposReservationSchema)(booking)
                )
                .filter(({ id }) => [...ids].includes(id))
                .map((booking) => [booking.id, booking])
            )
          );
    },
  });
  return { reads, layer };
};

const describe = (
  dotypos: ReturnType<typeof dotyposWith>,
  pass: StoredPassDetail = detail
) =>
  Effect.runPromise(
    describeAdminPass(pass).pipe(Effect.provide(dotypos.layer))
  );

test("carries a pass's instants as the ISO strings the wire accepts", async () => {
  const view = await describe(dotyposWith({ "table-synthetic": "Desk 1" }));

  expect(view).toMatchObject({
    createdAt: "2026-09-09T08:00:00Z",
    paidAt: null,
    attempts: [{ createdAt: "2026-09-09T08:01:00.5Z", refundedAt: null }],
    consent: [{ acceptedAt: "2026-09-09T08:00:30Z" }],
    withdrawal: { submittedAt: "2026-09-12T10:00:00Z", cancelledAt: null },
    moves: [
      {
        requestedAt: "2026-09-10T07:00:00Z",
        attachedAt: "2026-09-10T07:00:05Z",
      },
    ],
    deskLabels: [{ tableId, label: "Desk 1" }],
  });
  expect(Schema.decodeUnknownSync(AdminPassDetail)(view)).toEqual(view);
});

test("names only the desks the pass sits at or moved between", async () => {
  const view = await describe(
    dotyposWith({
      "table-synthetic": "Desk 1",
      "table-synthetic-2": " Desk 2 ",
      "table-unrelated": "Desk 9",
    })
  );
  expect(view.deskLabels).toEqual([
    { tableId, label: "Desk 1" },
    { tableId: otherTableId, label: "Desk 2" },
  ]);
});

test("shows a day at the table staff moved it to, without its booking number or customer", async () => {
  const view = await describe(
    dotyposWith({ "table-staff": "Desk 3" }, [
      { ...memberBooking, _tableId: "table-staff" },
    ]),
    { ...detail, moves: [] }
  );
  expect(view.days).toEqual([
    {
      id: reservationId,
      date,
      tableId: DotyposTableIdSchema.make("table-staff"),
      accessIssued: true,
      status: "confirmed",
    },
  ]);
  expect(view.deskLabels).toEqual([
    { tableId: DotyposTableIdSchema.make("table-staff"), label: "Desk 3" },
  ]);
});

test("shows no table for a day whose booking can't be read", async () => {
  const view = await describe(dotyposWith({}, "unreadable"));
  expect(view.days.map((day) => day.tableId)).toEqual([null]);
});

test("keeps the last table of an ended day without asking for its booking", async () => {
  const dotypos = dotyposWith({}, "unreadable");
  const view = await describe(dotypos, {
    ...detail,
    days: detail.days.map((day) => ({ ...day, status: "cancelled" as const })),
  });
  expect(view.days.map((day) => day.tableId)).toEqual([tableId]);
  expect(dotypos.reads).toEqual(["tables"]);
});

test("skips Dotypos for a pass without desks", async () => {
  const dotypos = dotyposWith({ "table-synthetic": "Desk 1" });
  const view = await describe(dotypos, { ...detail, days: [], moves: [] });
  expect(view.deskLabels).toEqual([]);
  expect(dotypos.reads).toEqual([]);
});
