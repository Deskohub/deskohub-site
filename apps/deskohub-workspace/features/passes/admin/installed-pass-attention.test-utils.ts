import { testEmailAddress } from "@deskohub/test-email";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type AdminCustomerPasses,
  type AdminCustomerPassesRequest,
  AdminHeldPassChanges,
  AdminHeldPassWithdrawals,
  type AdminPassChangeRefused,
  type AdminPassChangeRequest,
  type AdminPassChangeResult,
  AdminPassDetail,
  AdminPassesRpcs,
  type AdminPassesUnavailable,
  type AdminPassListRequest,
  type AdminPassLookup,
  type AdminPassPage,
  type AdminPassRequest,
  type AdminPassWithdrawalNotFound,
  type AdminPassWithdrawalRetryResult,
  type AdminReservationPassLink,
  type AdminReservationPassLinksRequest,
  AdminUnreleasedPasses,
  Caller,
  type WorkspaceCacheTag,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Schema } from "effect";
import { RpcServer } from "effect/rpc";
import {
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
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

export const passDetailFixture = Schema.decodeUnknownSync(AdminPassDetail)({
  pass: {
    id: "00000000-0000-4000-8000-000000000041",
    product: "entry-pack",
    tier: "open-space",
    entryCount: 5,
    entriesLeft: 5,
    status: "active",
    validFrom: "2026-11-01",
    validUntil: "2027-02-01",
    accessEndsOn: null,
    day: null,
    complimentary: false,
    claimed: true,
    holder: { customerId: null, name: null, email: null, deleted: false },
    buyer: null,
    paid: { value: 100_000, exponent: 2, currency: "CZK" },
  },
  storedStatus: "active",
  today: "2026-11-15",
  accessEndsOn: null,
  paymentState: "paid",
  fulfillmentState: "fulfilled",
  activePaymentAttemptId: null,
  createdAt: "2026-11-01T08:00:00Z",
  paidAt: "2026-11-01T08:00:00Z",
  coffee: false,
  monitor: null,
  attempts: [],
  consent: [],
  withdrawal: null,
  claims: [],
  days: [],
  moves: [],
  deskLabels: [],
  actions: {
    adjustment: {
      passId: "00000000-0000-4000-8000-000000000041",
      holderAccountId: "synthetic-holder",
      holderVersion: 0,
      product: "entry-pack",
      validFrom: "2026-11-01",
      validUntil: "2027-02-01",
      validityRange: { earliest: "2026-11-15", latest: null },
      today: "2026-11-15",
      paidValue: 100_000,
      complimentary: false,
      refundable: false,
      refundLimit: 0,
      refundCredits: [],
      unassignedRefund: 0,
      cancellationRefund: 0,
      offersReassignment: true,
      refusals: { validity: null, reassign: null, cancel: null },
    },
    audit: [
      {
        requestId: "00000000-0000-4000-8000-000000000042",
        requestedAt: "2026-11-10T08:00:00Z",
        reason: "Synthetic staff reason",
        change: "validity",
        status: "completed",
        conflicts: [],
        undecided: [],
        givenAway: [],
        cancelled: [],
        passed: [],
      },
    ],
  },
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

type PassViewAnswer<Payload, Success, Failure> = (
  input: Payload
) => Effect.Effect<Success, Failure>;

/** The pass views and changes a test opens on the paired API. */
export interface InstalledPassHandlers {
  readonly listPasses: PassViewAnswer<
    typeof AdminPassListRequest.Type,
    typeof AdminPassPage.Type,
    AdminPassesUnavailable
  >;
  readonly getPass: PassViewAnswer<
    typeof AdminPassRequest.Type,
    typeof AdminPassLookup.Type,
    AdminPassesUnavailable
  >;
  readonly listCustomerPasses: PassViewAnswer<
    typeof AdminCustomerPassesRequest.Type,
    typeof AdminCustomerPasses.Type,
    AdminPassesUnavailable
  >;
  readonly listReservationPassLinks: PassViewAnswer<
    typeof AdminReservationPassLinksRequest.Type,
    readonly (typeof AdminReservationPassLink.Type)[],
    AdminPassesUnavailable
  >;
  readonly changePass: PassViewAnswer<
    typeof AdminPassChangeRequest.Type,
    typeof AdminPassChangeResult.Type,
    AdminPassChangeRefused | AdminPassesUnavailable
  >;
  readonly retryWithdrawal: PassViewAnswer<
    typeof AdminPassRequest.Type,
    {
      readonly result: typeof AdminPassWithdrawalRetryResult.Type;
      readonly invalidated: readonly WorkspaceCacheTag[];
    },
    AdminPassWithdrawalNotFound | AdminPassesUnavailable
  >;
}

interface InstalledPassAttentionApiOptions extends AdministratorSessionOptions {
  readonly views?: Partial<InstalledPassHandlers>;
  readonly passesOpen?: () => Effect.Effect<boolean, AdminPassesUnavailable>;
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

const serveInstalledPassAttentionApi = (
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

  /** Refuses an RPC the test didn't open. */
  const answerView = <A, E>(
    rpc: string,
    answer: Effect.Effect<A, E> | undefined
  ) =>
    answer ? recordCall(rpc).pipe(Effect.andThen(answer)) : unexpected(rpc);

  const handlers = AdminPassesRpcs.toLayer(
    AdminPassesRpcs.of({
      "AdminPasses.getAvailability": () =>
        recordCall("AdminPasses.getAvailability").pipe(
          Effect.andThen(() => options.passesOpen?.() ?? Effect.succeed(false))
        ),
      "AdminPasses.listPasses": (input) =>
        answerView(
          "AdminPasses.listPasses",
          options.views?.listPasses?.(input)
        ),
      "AdminPasses.getPass": (input) =>
        answerView("AdminPasses.getPass", options.views?.getPass?.(input)),
      "AdminPasses.listCustomerPasses": (input) =>
        answerView(
          "AdminPasses.listCustomerPasses",
          options.views?.listCustomerPasses?.(input)
        ),
      "AdminPasses.listReservationPassLinks": (input) =>
        answerView(
          "AdminPasses.listReservationPassLinks",
          options.views?.listReservationPassLinks?.(input)
        ),
      "AdminPasses.changePass": (input) =>
        answerView(
          "AdminPasses.changePass",
          options.views?.changePass?.(input)
        ),
      "AdminPasses.retryWithdrawal": (input) =>
        answerView(
          "AdminPasses.retryWithdrawal",
          options.views?.retryWithdrawal?.(input)
        ),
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

  const handlersLayer = handlers.pipe(
    Layer.provideMerge(
      Layer.mergeAll(access.layer, WorkspaceRpcSerialization, Logger.layer([]))
    )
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

export const installedPassPreviews = (
  recordAccess: typeof recordAdministratorAccess
) => {
  const { openBootSession, disposables, openAdministrationPreview } =
    administrationPreviewFixtures();
  const openInstalledPassPreview = (
    target: PreviewProofTarget,
    options: InstalledPassAttentionApiOptions
  ) => {
    const access = recordAccess({
      ...options,
      isReviewAccount: () => Effect.succeed(options.review ?? false),
    });
    return openAdministrationPreview(
      target,
      serveInstalledPassAttentionApi(target, options, access, disposables)
    );
  };

  return { openBootSession, disposables, openInstalledPassPreview };
};
