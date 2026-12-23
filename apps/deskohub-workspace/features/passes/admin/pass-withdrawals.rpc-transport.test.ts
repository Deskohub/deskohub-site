import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { AdministrationPassWithdrawalRetryResultType } from "@deskohub/workspace-admin-api";
import { PassWithdrawalAdministration } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawal-administration.service";
import { PassWithdrawalNotFoundError } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals";
import {
  AdminPassesUnavailable,
  AdminPassWithdrawalNotFound,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { orderIdSchema } from "@/features/order";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

mock.module("server-only", () => ({}));
const { access } = await mockAdministrationActionRequest({
  administrator: "pass-withdrawal-retry",
  referer: "https://deskohub.test/en-US/admin/passes",
});

const revalidated: string[] = [];
const expired: string[] = [];
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  revalidatePath: (path: string) => revalidated.push(path),
  updateTag: (tag: string) => expired.push(tag),
}));

let transport: "local" | "rpc" = "local";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.sync(() => ({
    transport,
    preview: undefined,
  })),
}));

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
const result: AdministrationPassWithdrawalRetryResultType = {
  outcome: "settled",
  withdrawal: {
    passId,
    product: "unlimited",
    submittedAt: "2026-12-01T08:00:00Z",
    refundAmount: { value: 450_000, exponent: 2, currency: "CZK" },
    settlement: "settled",
    steps: [],
    isHeldUp: false,
    blocker: null,
    days: [],
    givenAwayDates: [],
  },
};

const localRetries: string[] = [];
let localAnswer: ReturnType<PassWithdrawalAdministration["Service"]["retry"]>;
const originalAdministration = PassWithdrawalAdministration.Default;
PassWithdrawalAdministration.Default = Layer.mock(PassWithdrawalAdministration)(
  {
    retry: (id) =>
      Effect.suspend(() => {
        localRetries.push(id);
        return localAnswer;
      }),
  }
);
const { AdministrationActionLog } = await import(
  "@/features/admin-cli/administration-action-log.service"
);
const started: string[] = [];
const originalActionLog = AdministrationActionLog.Live;
AdministrationActionLog.Live = Layer.mock(AdministrationActionLog)({
  start: ({ operation }) =>
    Effect.sync(() => {
      started.push(operation);
      return "admin-action";
    }),
  finish: () => Effect.void,
});
const { WithdrawalService } = await import(
  "@/features/withdrawal/backend/withdrawal.service"
);
const originalWithdrawals = WithdrawalService.Live;
WithdrawalService.Live = Layer.mock(WithdrawalService)({});

type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
const remoteRetries: unknown[] = [];
let remoteAnswer: Effect.Effect<unknown, unknown> = Effect.die("unset");
const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (
      client: Pick<RpcClient, "retryAdministrationPassWithdrawal">
    ) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      retryAdministrationPassWithdrawal: <P>(payload: P) => {
        remoteRetries.push(payload);
        return remoteAnswer;
      },
    }),
}));

// Imported after the substitutions, since the layers are taken on load.
const { retryAdministrationPassWithdrawal } = await import(
  "./pass-withdrawal-action"
);
const { m } = await import("@/features/administration/i18n");

afterAll(() => {
  PassWithdrawalAdministration.Default = originalAdministration;
  AdministrationActionLog.Live = originalActionLog;
  WithdrawalService.Live = originalWithdrawals;
});

beforeEach(() => {
  access.set("administrator");
  for (const calls of [
    localRetries,
    remoteRetries,
    started,
    revalidated,
    expired,
  ])
    calls.length = 0;
  localAnswer = Effect.succeed(result);
  remoteAnswer = Effect.succeed({ result, invalidated: [] });
});

const notFound = {
  serverError: m.passesWithdrawalNotFound({}, { locale: "en-US" }),
};

describe("retrying a pass withdrawal", () => {
  test("settles it here, records the action and refreshes the pass", async () => {
    transport = "local";
    const answer = await retryAdministrationPassWithdrawal({ passId });
    expect(answer.data).toEqual({ outcome: "settled" });
    expect(localRetries).toEqual([passId]);
    expect(started).toEqual(["administration.retryPassWithdrawal"]);
    expect(revalidated.some((path) => path.includes(passId))).toBe(true);
  });

  test("settles it on the backend and expires the caches it staled", async () => {
    transport = "rpc";
    remoteAnswer = Effect.succeed({
      result,
      invalidated: ["workspace-reservation-records"],
    });
    const answer = await retryAdministrationPassWithdrawal({ passId });
    expect(answer.data).toEqual({ outcome: "settled" });
    expect(remoteRetries).toEqual([{ passId }]);
    expect(localRetries).toEqual([]);
    expect(expired).toEqual(["workspace-reservation-records"]);
  });

  test("words a pass without a withdrawal the same in both places", async () => {
    transport = "local";
    localAnswer = Effect.fail(new PassWithdrawalNotFoundError());
    expect(await retryAdministrationPassWithdrawal({ passId })).toEqual(
      notFound
    );
    transport = "rpc";
    remoteAnswer = Effect.fail(new AdminPassWithdrawalNotFound());
    expect(await retryAdministrationPassWithdrawal({ passId })).toEqual(
      notFound
    );
  });

  test("says when the backend can't run it", async () => {
    transport = "rpc";
    remoteAnswer = Effect.fail(new AdminPassesUnavailable());
    expect(await retryAdministrationPassWithdrawal({ passId })).toEqual({
      serverError: m.administrationWithdrawalRetryUnavailable(
        {},
        { locale: "en-US" }
      ),
    });
  });

  for (const denied of ["not-administrator", "signed-out"] as const) {
    test(`settles nothing for a ${denied} caller`, async () => {
      transport = "local";
      access.set(denied);
      const answer = await retryAdministrationPassWithdrawal({ passId });
      expect(answer.data).toBeUndefined();
      expect(answer.serverError).toBeString();
      expect(localRetries).toEqual([]);
      expect(started).toEqual([]);
    });
  }
});
