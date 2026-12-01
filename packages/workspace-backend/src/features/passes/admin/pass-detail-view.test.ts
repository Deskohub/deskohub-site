import { expect, test } from "bun:test";
import {
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
} from "@deskohub/dotypos";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { legalEvidenceEventIdSchema } from "@deskohub/workspace-domain/features/checkout/legal-evidence";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { AdminPassDetail } from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { describeAdminPass, toAdminPassDetailView } from "./pass-detail-view";
import type { AdminPassDetail as StoredPassDetail } from "./pass-reads";

const instant = (value: string) => Temporal.Instant.from(value);
const date = plainDateStringSchema.make("2026-09-10");
const tableId = DotyposTableIdSchema.make("table-synthetic");
const otherTableId = DotyposTableIdSchema.make("table-synthetic-2");
const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);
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
      tableId,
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

test("carries a pass's instants as the ISO strings the wire accepts", () => {
  const view = toAdminPassDetailView(detail, [{ tableId, label: "Desk 1" }]);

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

const tables = (names: Readonly<Record<string, string>>) => {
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
  });
  return { reads, layer };
};

test("names only the desks the pass sits at or moved between", async () => {
  const dotypos = tables({
    "table-synthetic": "Desk 1",
    "table-synthetic-2": " Desk 2 ",
    "table-unrelated": "Desk 9",
  });
  const view = await Effect.runPromise(
    describeAdminPass(detail).pipe(Effect.provide(dotypos.layer))
  );
  expect(view.deskLabels).toEqual([
    { tableId, label: "Desk 1" },
    { tableId: otherTableId, label: "Desk 2" },
  ]);
});

test("skips Dotypos for a pass without desks", async () => {
  const dotypos = tables({ "table-synthetic": "Desk 1" });
  const view = await Effect.runPromise(
    describeAdminPass({ ...detail, days: [], moves: [] }).pipe(
      Effect.provide(dotypos.layer)
    )
  );
  expect(view.deskLabels).toEqual([]);
  expect(dotypos.reads).toEqual([]);
});
