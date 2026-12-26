import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  AdminReservationAccessRefused,
  AdminReservationMutationRefused,
  AdminReservationsUnavailable,
  AdminReservationWithdrawalNotFound,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { m } from "./i18n";
import {
  getReservationAccessErrorMessage,
  getReservationCancellationErrorMessage,
  getReservationRestorationErrorMessage,
} from "./reservation-error-messages";

const request = await mockAdministrationActionRequest({
  administrator: "reservation-rpc-operator",
  referer: "https://deskohub.test/en-US/admin/reservations",
});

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
type ReservationsClient = Pick<
  RpcClient,
  | "cancelAdministrationReservation"
  | "restoreAdministrationReservation"
  | "settleAdministrationReservationWithdrawal"
  | "mutateAdministrationReservationAccess"
>;

const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const answer =
  (name: string) =>
  (payload: Parameters<ReservationsClient[keyof ReservationsClient]>[0]) => {
    remoteCalls.push({ name, payload });
    return remoteResult;
  };
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: ReservationsClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      cancelAdministrationReservation: answer("cancel"),
      restoreAdministrationReservation: answer("restore"),
      settleAdministrationReservationWithdrawal: answer("settleWithdrawal"),
      mutateAdministrationReservationAccess: answer("mutateAccess"),
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const {
  cancelAdministrationReservation,
  mutateReservationAccess,
  restoreAdministrationReservation,
  settleAdministrationReservationWithdrawal,
} = await import("./actions");

const reservationId = "synthetic-reservation";
const invoiceId = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  request.reset();
  remoteCalls.length = 0;
  updateTag.mockClear();
  revalidate.mockClear();
});

describe("reservation mutations over the Workspace backend", () => {
  test("cancels remotely and expires the backend's cache tags", async () => {
    const result = {
      outcome: "cancelled",
      email: "sent",
      invoice: {
        outcome: "cancelled",
        invoiceId,
        invoiceNumber: "2026-0001",
        correctiveDocumentNumber: "D2026-0001",
        notices: {
          customer: "processing",
          internal: "accepted",
          needsAttention: false,
        },
      },
    };
    remoteResult = Effect.succeed({
      result,
      invalidated: ["workspace-availability-reservations"],
    });

    expect(
      await cancelAdministrationReservation({
        reservationId,
        sendCancellationEmail: true,
      })
    ).toEqual({ data: result });
    expect(remoteCalls).toEqual([
      {
        name: "cancel",
        payload: { reservationId, sendCancellationEmail: true },
      },
    ]);
    expect(updateTag).toHaveBeenCalledWith(
      "workspace-availability-reservations"
    );
    expect(revalidate).toHaveBeenCalledWith(
      `/admin/reservations/${reservationId}`
    );
  });

  test("words a remote cancellation refusal like the local one", async () => {
    remoteResult = Effect.fail(
      new AdminReservationMutationRefused({
        code: "not_cancellable",
        reason: "pending_payment",
      })
    );

    expect(
      await cancelAdministrationReservation({
        reservationId,
        sendCancellationEmail: false,
      })
    ).toEqual({
      serverError: getReservationCancellationErrorMessage(
        "pending_payment",
        "en-US"
      ),
    });
    expect(revalidate).not.toHaveBeenCalled();
  });

  test("restores remotely and keeps a pending invoice's empty identifiers", async () => {
    const result = {
      outcome: "restored",
      email: "sent",
      access: "issued",
      invoice: { outcome: "retrying", invoiceId: null, invoiceNumber: null },
    };
    remoteResult = Effect.succeed({
      result,
      invalidated: [
        "workspace-availability-reservations",
        "workspace-reservation-records",
      ],
    });

    expect(
      await restoreAdministrationReservation({
        reservationId,
        acknowledgeRefundedPayment: false,
        sendRestorationEmail: true,
      })
    ).toEqual({ data: result });
    expect(updateTag).toHaveBeenCalledWith("workspace-reservation-records");
  });

  test("carries the refunded payment of a remote restore refusal", async () => {
    const refundedPayment = {
      amount: { value: 12_100, exponent: 2, currency: "CZK" },
      coverage: "full" as const,
    };
    remoteResult = Effect.fail(
      new AdminReservationMutationRefused({
        code: "not_restorable",
        reason: "refund_acknowledgement_required",
        refundedPayment,
      })
    );

    expect(
      await restoreAdministrationReservation({
        reservationId,
        acknowledgeRefundedPayment: false,
        sendRestorationEmail: false,
      })
    ).toEqual({
      serverError: getReservationRestorationErrorMessage(
        "refund_acknowledgement_required",
        "en-US",
        refundedPayment
      ),
    });
  });

  test("words a remote missing withdrawal and an unavailable backend", async () => {
    remoteResult = Effect.fail(new AdminReservationWithdrawalNotFound());
    expect(
      await settleAdministrationReservationWithdrawal({ reservationId })
    ).toEqual({
      serverError: m.administrationWithdrawalRetryNotFound(
        {},
        { locale: "en-US" }
      ),
    });

    remoteResult = Effect.fail(new AdminReservationsUnavailable());
    expect(
      await settleAdministrationReservationWithdrawal({ reservationId })
    ).toEqual({
      serverError: m.administrationWithdrawalRetryUnavailable(
        {},
        { locale: "en-US" }
      ),
    });
    expect(remoteCalls).toEqual([
      { name: "settleWithdrawal", payload: { reservationId } },
      { name: "settleWithdrawal", payload: { reservationId } },
    ]);
  });

  test("settles a withdrawal remotely and expires the backend's cache tags", async () => {
    remoteResult = Effect.succeed({
      result: { outcome: "settled" },
      invalidated: ["workspace-reservation-records"],
    });

    expect(
      await settleAdministrationReservationWithdrawal({ reservationId })
    ).toHaveProperty("data");
    expect(updateTag.mock.calls).toEqual([["workspace-reservation-records"]]);
  });

  test("sends the access mutation apart from its reservation", async () => {
    remoteResult = Effect.succeed({
      result: { grantState: "issued" },
      invalidated: ["workspace-reservation-records"],
    });

    expect(
      await mutateReservationAccess({ reservationId, kind: "retry-failed" })
    ).toEqual({ data: { grantState: "issued" } });
    expect(updateTag.mock.calls).toEqual([["workspace-reservation-records"]]);
    expect(remoteCalls).toEqual([
      {
        name: "mutateAccess",
        payload: { reservationId, mutation: { kind: "retry-failed" } },
      },
    ]);

    remoteResult = Effect.fail(
      new AdminReservationAccessRefused({ reason: "invalid_state" })
    );
    expect(
      await mutateReservationAccess({ reservationId, kind: "retry-failed" })
    ).toEqual({
      serverError: getReservationAccessErrorMessage("invalid_state", "en-US"),
    });
  });
});
