import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  AdminPaymentsUnavailable,
  FioRefundUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { fioPendingRefund } from "./fio-settlement.fixtures";
import { m } from "./i18n";

const request = await mockAdministrationActionRequest({
  administrator: "fio-rpc-operator",
  referer: "https://deskohub.test/en-US/admin/orders",
});

const localLayer = mock(() => Effect.die("local transport not expected"));
const settlementModule = await import(
  "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository"
);
mock.module(
  "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository",
  () => ({
    ...settlementModule,
    FioPaymentSettlementRepository: Object.assign(
      class extends settlementModule.FioPaymentSettlementRepository {},
      { Default: Layer.effectDiscard(Effect.suspend(localLayer)) }
    ),
  })
);

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.succeed({
    transport: "rpc",
    preview: undefined,
  }),
}));

const updateTag = mock();
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, updateTag }));
const revalidate = mock();
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: revalidate,
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type PaymentsClient = Pick<
  RpcClient,
  "listFioOrderMovements" | "listFioSettlementQueue" | "recordFioManualRefund"
>;

const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const answer =
  (name: string) => (payload: Readonly<Record<string, string>>) => {
    remoteCalls.push({ name, payload });
    return remoteResult;
  };
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: PaymentsClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      listFioOrderMovements: answer("listFioOrderMovements"),
      listFioSettlementQueue: answer("listFioSettlementQueue"),
      recordFioManualRefund: answer("recordFioManualRefund"),
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { recordFioManualRefund } = await import("./fio-refund-action");
const { loadAdministrationFioQueue } = await import(
  "./fio-settlement-page-data.server"
);

const settlementId = fioPendingRefund.id;

beforeEach(() => {
  request.reset();
  remoteCalls.length = 0;
  updateTag.mockClear();
  revalidate.mockClear();
});

describe("FIO settlements over the Workspace backend", () => {
  test("records a refund remotely and replays the backend's cache tags", async () => {
    remoteResult = Effect.succeed({
      result: {
        orderId: fioPendingRefund.orderId,
        refundedAt: "2026-09-10T09:00:00Z",
      },
      invalidated: ["reservations"],
    });

    expect(await recordFioManualRefund({ settlementId })).toEqual({
      data: {
        orderId: fioPendingRefund.orderId,
        refundedAt: "2026-09-10T09:00:00Z",
      },
    });
    expect(remoteCalls).toEqual([
      { name: "recordFioManualRefund", payload: { settlementId } },
    ]);
    expect(updateTag).toHaveBeenCalledWith("reservations");
    expect(revalidate).toHaveBeenCalledWith(
      `/admin/orders/${fioPendingRefund.orderId}`
    );
    expect(localLayer).not.toHaveBeenCalled();
  });

  test("records the return of a transfer without an order remotely", async () => {
    remoteResult = Effect.succeed({
      result: { refundedAt: "2026-09-10T09:00:00Z" },
      invalidated: [],
    });

    expect(await recordFioManualRefund({ settlementId })).toEqual({
      data: { orderId: null, refundedAt: "2026-09-10T09:00:00Z" },
    });
  });

  test("words a remote refusal like the local one", async () => {
    remoteResult = Effect.fail(new FioRefundUnavailable());

    expect(await recordFioManualRefund({ settlementId })).toEqual({
      serverError: m.administrationFioRefundUnavailable(
        {},
        { locale: "en-US" }
      ),
    });
    expect(revalidate).not.toHaveBeenCalled();
  });

  test("keeps the generic failure copy when the ledger is unavailable", async () => {
    remoteResult = Effect.fail(new AdminPaymentsUnavailable());

    expect(await recordFioManualRefund({ settlementId })).toEqual({
      serverError: m.administrationFioRefundFailed({}, { locale: "en-US" }),
    });
  });

  test("reads the staff queue remotely with instants restored", async () => {
    remoteResult = Effect.succeed([
      {
        ...fioPendingRefund,
        observedAt: fioPendingRefund.observedAt.toString(),
        refundedAt: null,
        refundTargetValue: null,
      },
    ]);

    const page = await loadAdministrationFioQueue("refund_required", undefined);
    expect(page.movements).toEqual([
      { ...fioPendingRefund, refundedAt: null, refundTargetValue: null },
    ]);
    expect(page.movements[0]?.observedAt).toBeInstanceOf(Temporal.Instant);
    expect(remoteCalls).toEqual([
      { name: "listFioSettlementQueue", payload: { kind: "refund_required" } },
    ]);
  });

  test.each([
    ["refund_required", true],
    ["discrepancy", false],
  ] as const)(
    "reads %s from a backend that doesn't say whether it can be recorded",
    async (disposition, canRecordRefund) => {
      const {
        canRecordRefund: _recordable,
        orderKind: _kind,
        recoveryNeededReview: _reviewed,
        ...earlier
      } = fioPendingRefund;
      remoteResult = Effect.succeed([
        {
          ...earlier,
          disposition,
          observedAt: fioPendingRefund.observedAt.toString(),
        },
      ]);

      const page = await loadAdministrationFioQueue(
        "refund_required",
        undefined
      );
      expect(page.movements).toEqual([
        { ...fioPendingRefund, disposition, canRecordRefund, orderKind: null },
      ]);
    }
  );

  test("never calls the backend for a non-administrator", async () => {
    request.access.set("not-administrator");

    expect(await recordFioManualRefund({ settlementId })).toHaveProperty(
      "serverError"
    );
    expect(remoteCalls).toHaveLength(0);
  });
});
