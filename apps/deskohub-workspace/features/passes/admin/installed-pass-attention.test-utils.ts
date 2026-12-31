import { testEmailAddress } from "@deskohub/test-email";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminHeldPassChanges,
  AdminHeldPassWithdrawals,
  AdminPassesRpcs,
  type AdminPassesUnavailable,
  AdminUnreleasedPasses,
  Caller,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Schema } from "effect";
import { RpcServer } from "effect/rpc";
import { serveAdministrationApi } from "@/features/administration/installed-administration.test-utils";
export const syntheticSessionCookie =
  "__Secure-better-auth.session_token=synthetic-pass-attention-session";
export const syntheticNoisyCookies = `${syntheticSessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

export const syntheticPreviewAdminUser = {
  id: "synthetic-pass-attention-admin",
  email: testEmailAddress("installed-pass-attention-admin"),
  emailVerified: true,
  name: "Synthetic Pass Attention Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const heldChangesFixture = Schema.decodeUnknownSync(
  AdminHeldPassChanges
)({
  total: 12,
  changes: [
    {
      passId: "00000000-0000-4000-8000-000000000011",
      product: "unlimited",
      change: "validity",
      requestedAt: "2026-12-01T08:00:00Z",
      lastAttemptAt: "2026-12-01T09:15:00Z",
      isBeingUndone: true,
      days: ["2026-12-10"],
      undecidedBookings: [],
    },
    {
      passId: "00000000-0000-4000-8000-000000000012",
      product: "entry-pack",
      change: "cancel",
      requestedAt: "2026-12-02T10:30:00Z",
      lastAttemptAt: null,
      isBeingUndone: false,
      days: [],
      undecidedBookings: [
        {
          reservationId: "00000000-0000-4000-8000-000000000099",
          day: "2026-12-12",
        },
      ],
    },
  ],
});

export const heldWithdrawalsFixture = Schema.decodeUnknownSync(
  AdminHeldPassWithdrawals
)({
  total: 9,
  withdrawals: [
    {
      passId: "00000000-0000-4000-8000-000000000021",
      product: "unlimited",
      submittedAt: "2026-12-01T07:00:00Z",
    },
    {
      passId: "00000000-0000-4000-8000-000000000022",
      product: "entry-pack",
      submittedAt: "2026-12-02T07:30:00Z",
    },
  ],
});

export const unreleasedPassesFixture = Schema.decodeUnknownSync(
  AdminUnreleasedPasses
)({
  total: 7,
  passes: [
    {
      passId: "00000000-0000-4000-8000-000000000031",
      validFrom: "2026-12-05",
      days: [
        {
          date: "2026-12-10",
          reason: "two-bookings",
          bookedOn: ["2026-12-10", "2026-12-14"],
        },
        {
          date: "2026-12-16",
          reason: "not-cancelled",
          bookedOn: ["2026-12-16"],
        },
        {
          date: "2026-12-19",
          reason: "desk-move",
          bookedOn: [],
        },
      ],
    },
  ],
});

export const localHeldChangesFixture = Schema.decodeUnknownSync(
  AdminHeldPassChanges
)({
  total: 1,
  changes: [
    {
      passId: "00000000-0000-4000-8000-000000000111",
      product: "entry-pack",
      change: "grant",
      requestedAt: "2026-12-03T08:00:00Z",
      lastAttemptAt: null,
      isBeingUndone: false,
      days: [],
      undecidedBookings: [],
    },
  ],
});

export const localHeldWithdrawalsFixture = Schema.decodeUnknownSync(
  AdminHeldPassWithdrawals
)({
  total: 1,
  withdrawals: [
    {
      passId: "00000000-0000-4000-8000-000000000121",
      product: "unlimited",
      submittedAt: "2026-12-03T07:00:00Z",
    },
  ],
});

export const localUnreleasedPassesFixture = Schema.decodeUnknownSync(
  AdminUnreleasedPasses
)({
  total: 1,
  passes: [
    {
      passId: "00000000-0000-4000-8000-000000000131",
      validFrom: "2026-12-06",
      days: [
        {
          date: "2026-12-20",
          reason: "not-cancelled",
          bookedOn: ["2026-12-20"],
        },
      ],
    },
  ],
});

export interface InstalledPassAttentionApiOptions
  extends AdministratorSessionOptions {
  readonly review?: boolean;
  readonly listHeldChanges?: () => Effect.Effect<
    typeof AdminHeldPassChanges.Type,
    AdminPassesUnavailable
  >;
  readonly listHeldWithdrawals?: () => Effect.Effect<
    typeof AdminHeldPassWithdrawals.Type,
    AdminPassesUnavailable
  >;
  readonly listUnreleased?: () => Effect.Effect<
    typeof AdminUnreleasedPasses.Type,
    AdminPassesUnavailable
  >;
}

export const serveInstalledPassAttentionApi = (
  expected: PreviewProofTarget,
  options: InstalledPassAttentionApiOptions,
  access: ReturnType<typeof recordAdministratorAccess>,
  disposables: (() => Promise<void>)[]
) => {
  const handlerCalls: Array<{
    readonly rpc: string;
    readonly locale: string;
  }> = [];
  const unexpectedRpcCalls: string[] = [];

  const recordCall = (rpc: string) =>
    Effect.flatMap(Caller, ({ locale }) =>
      Effect.sync(() => {
        handlerCalls.push({ rpc, locale });
      })
    );

  const unexpected = (rpc: string) =>
    Effect.suspend(() => {
      unexpectedRpcCalls.push(rpc);
      return Effect.die(`unexpected non-attention pass RPC: ${rpc}`);
    });

  const handlers = AdminPassesRpcs.toLayer(
    AdminPassesRpcs.of({
      "AdminPasses.listPasses": () => unexpected("AdminPasses.listPasses"),
      "AdminPasses.getPass": () => unexpected("AdminPasses.getPass"),
      "AdminPasses.listCustomerPasses": () =>
        unexpected("AdminPasses.listCustomerPasses"),
      "AdminPasses.listReservationPassLinks": () =>
        unexpected("AdminPasses.listReservationPassLinks"),
      "AdminPasses.changePass": () => unexpected("AdminPasses.changePass"),
      "AdminPasses.retryWithdrawal": () =>
        unexpected("AdminPasses.retryWithdrawal"),
      "AdminPasses.listHeldChanges": () =>
        recordCall("AdminPasses.listHeldChanges").pipe(
          Effect.andThen(
            options.listHeldChanges
              ? options.listHeldChanges()
              : Effect.succeed(heldChangesFixture)
          )
        ),
      "AdminPasses.listHeldWithdrawals": () =>
        recordCall("AdminPasses.listHeldWithdrawals").pipe(
          Effect.andThen(
            options.listHeldWithdrawals
              ? options.listHeldWithdrawals()
              : Effect.succeed(heldWithdrawalsFixture)
          )
        ),
      "AdminPasses.listUnreleased": () =>
        recordCall("AdminPasses.listUnreleased").pipe(
          Effect.andThen(
            options.listUnreleased
              ? options.listUnreleased()
              : Effect.succeed(unreleasedPassesFixture)
          )
        ),
    })
  );

  const handlersLayer = Layer.mergeAll(
    handlers,
    access.layer,
    WorkspaceRpcSerialization,
    Logger.layer([])
  );
  const answer = serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: AdminPassesRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(Layer.provide(handlersLayer))
  );

  const { forwardedCookies, sessionQueries, grantLookups, actionLog } = access;
  return {
    forwardedCookies,
    sessionQueries,
    grantLookups,
    actionLog,
    handlerCalls,
    unexpectedRpcCalls,
    answer,
  };
};
