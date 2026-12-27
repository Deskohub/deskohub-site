import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  AdminPassChangeRefused,
  AdminPassesUnavailable,
  BackendUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Layer } from "effect";
import { orderIdSchema } from "@/features/order";
import type { passActionInputSchema } from "./pass-action-input";

let transport: "local" | "rpc" = "rpc";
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

const requestContext = await import(
  "@/shared/backend/workspace-request-context"
);
mock.module("@/shared/backend/workspace-request-context", () => ({
  ...requestContext,
  currentRequestHeaders: Effect.succeed(new Headers()),
}));

// The local change runs over services this test substitutes.
const { WorkspaceDatabase } = await import("@/db/database.service");
const originalDatabase = WorkspaceDatabase.Default;
WorkspaceDatabase.Default = Layer.mock(WorkspaceDatabase)({});
const { WorkspaceDatabaseAdvisoryLock } = await import(
  "@/db/postgres-advisory-lock"
);
const originalLock = WorkspaceDatabaseAdvisoryLock.Default;
WorkspaceDatabaseAdvisoryLock.Default = Layer.mock(
  WorkspaceDatabaseAdvisoryLock
)({});
const originalCalendar = GoogleCalendarWorkspaceLimitationsService.Live;
GoogleCalendarWorkspaceLimitationsService.Live = Layer.mock(
  GoogleCalendarWorkspaceLimitationsService
)({});
const originalRepository = WorkspaceReservationRepository.Live;
WorkspaceReservationRepository.Live = Layer.mock(
  WorkspaceReservationRepository
)({});
const dotyposConfig = await import("@/shared/backend/config/dotypos.config");
mock.module("@/shared/backend/config/dotypos.config", () => ({
  ...dotyposConfig,
  WorkspaceDotyposLayer: Layer.empty,
}));
const canceller = await import(
  "@/features/administration/pass-reservation-canceller"
);
mock.module("@/features/administration/pass-reservation-canceller", () => ({
  ...canceller,
  PassReservationCancellerLive: Layer.empty,
}));
const releaseGate = await import("../backend/cowork-passes-release-gate");
mock.module("../backend/cowork-passes-release-gate", () => ({
  ...releaseGate,
  CoworkPassesReleaseGateForRun: Layer.empty,
}));

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000002");
const localCalls: unknown[] = [];
const changeModule = await import(
  "@deskohub/workspace-backend/features/passes/admin/change-pass"
);
mock.module(
  "@deskohub/workspace-backend/features/passes/admin/change-pass",
  () => ({
    ...changeModule,
    changePass: (input: typeof passActionInputSchema.Type, locale: string) =>
      Effect.sync(() => {
        localCalls.push({ input, locale });
        return { passId, status: "completed" as const };
      }),
  })
);

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (
      client: Pick<
        RpcClient,
        | "changeAdministrationPass"
        | "listAdministrationHeldPassChanges"
        | "listAdministrationHeldPassWithdrawals"
        | "listAdministrationUnreleasedPasses"
      >
    ) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      changeAdministrationPass: <P>(payload: P) => {
        remoteCalls.push(payload);
        return remoteResult;
      },
      listAdministrationHeldPassChanges: () => remoteResult,
      listAdministrationHeldPassWithdrawals: () => remoteResult,
      listAdministrationUnreleasedPasses: () => remoteResult,
    }),
}));

const { PassChangeRefused } = await import("./pass-change-records");
const {
  changeAdministrationPass,
  listAdministrationHeldPassChanges,
  listAdministrationUnreleasedPasses,
} = await import("./pass-change-transport.server");
const { listAdministrationHeldPassWithdrawals } = await import(
  "./pass-withdrawals-transport.server"
);

afterAll(() => {
  WorkspaceDatabase.Default = originalDatabase;
  WorkspaceDatabaseAdvisoryLock.Default = originalLock;
  GoogleCalendarWorkspaceLimitationsService.Live = originalCalendar;
  WorkspaceReservationRepository.Live = originalRepository;
});

const reassignment: typeof passActionInputSchema.Type = {
  requestId: "00000000-0000-4000-8000-000000000003",
  reason: "Synthetic reassignment",
  change: {
    _tag: "cancel",
    passId,
    expectedValidUntil: "2026-12-31",
    refundValue: 0,
    sendCancellationEmail: false,
  },
} as const satisfies typeof passActionInputSchema.Encoded;

const grant = {
  requestId: "00000000-0000-4000-8000-000000000004",
  reason: "Synthetic grant",
  change: {
    _tag: "grant",
    email: testEmailAddress("pass-change-recipient"),
    selection: { kind: "entry-pack", tier: "open-space", size: 5 },
  },
} as const;

beforeEach(() => {
  localCalls.length = 0;
  remoteCalls.length = 0;
});

describe("pass changes over the Workspace backend", () => {
  beforeEach(() => {
    transport = "rpc";
  });

  test("sends the change with the action's locale", async () => {
    remoteResult = Effect.succeed({ passId, status: "pending" });

    expect(
      await Effect.runPromise(changeAdministrationPass("cs-CZ", grant))
    ).toEqual({ passId, status: "pending" });
    expect(remoteCalls).toEqual([{ ...grant, locale: "cs-CZ" }]);
    expect(localCalls).toEqual([]);
  });

  test("keeps the reason of a change the backend refused", async () => {
    remoteResult = Effect.fail(
      new AdminPassChangeRefused({ reason: "refund-limit" })
    );

    const exit = await Effect.runPromiseExit(
      changeAdministrationPass("en-US", reassignment)
    );

    expect(exit).toEqual(
      Exit.fail(new PassChangeRefused({ reason: "refund-limit" }))
    );
  });

  test("passes an unavailable backend on as a failure", async () => {
    remoteResult = Effect.fail(new AdminPassesUnavailable());

    const exit = await Effect.runPromiseExit(
      changeAdministrationPass("en-US", reassignment)
    );

    expect(exit).toEqual(Exit.fail(new AdminPassesUnavailable()));
  });
});

describe("held-up lists over the Workspace backend", () => {
  const lists = [
    listAdministrationHeldPassChanges("en-US"),
    listAdministrationHeldPassWithdrawals("en-US"),
    listAdministrationUnreleasedPasses("en-US"),
  ];
  beforeEach(() => {
    transport = "rpc";
  });

  test("are empty on an older backend that doesn't have them", async () => {
    remoteResult = Effect.fail(
      new BackendUnavailable({ reason: "unsupported" })
    );
    for (const list of lists)
      expect(await Effect.runPromise(list)).toMatchObject({ total: 0 });
  });

  test("fail when the backend can't answer", async () => {
    const failure = new BackendUnavailable({ reason: "protocol" });
    remoteResult = Effect.fail(failure);
    for (const list of lists)
      expect(await Effect.runPromiseExit(list)).toEqual(Exit.fail(failure));
  });
});

describe("pass changes in process", () => {
  beforeEach(() => {
    transport = "local";
  });

  test("changes the pass locally without calling the backend", async () => {
    expect(
      await Effect.runPromise(changeAdministrationPass("en-US", reassignment))
    ).toEqual({ passId, status: "completed" });
    expect(localCalls).toEqual([{ input: reassignment, locale: "en-US" }]);
    expect(remoteCalls).toEqual([]);
  });
});
