import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { reservationInviteeKeyIdSchema } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-invitee";
import {
  layerCallerContextClient,
  ReservationInvitationUnavailable,
  ReservationInviteeRpcs,
} from "@deskohub/workspace-rpc";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option, Redacted, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { CacheInvalidation } from "../../shared/cache-invalidation";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import { ReservationAuthorizationService } from "../reservation/backend/reservation-authorization.service";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../reservation/backend/workspace-reservation.service";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import { InvitationAddRefused } from "./backend/add-reservation-invitees";
import { InvitationResendRefused } from "./backend/reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "./backend/reservation-invitee-email-keys.service";
import { ReservationInviteeNoticeWorker } from "./backend/reservation-invitee-notice-worker";
import { ReservationInvitees } from "./backend/reservation-invitees.service";

type Outcome = Effect.Effect<unknown, unknown, CacheInvalidation>;

let addOutcome: Outcome = Effect.succeed({ added: 0 });
let resendOutcome: Outcome = Effect.succeed({});
const calls: unknown[] = [];

const addModule = await import("./backend/add-reservation-invitees");
mock.module("./backend/add-reservation-invitees", () => ({
  ...addModule,
  addAuthorizedReservationInvitees: (
    input: Parameters<typeof addModule.addAuthorizedReservationInvitees>[0]
  ) =>
    Effect.suspend(() => {
      calls.push(input);
      return addOutcome;
    }),
}));
const resendModule = await import("./backend/resend-reservation-invitation");
mock.module("./backend/resend-reservation-invitation", () => ({
  ...resendModule,
  resendAuthorizedReservationInvitation: (
    input: Parameters<
      typeof resendModule.resendAuthorizedReservationInvitation
    >[0]
  ) =>
    Effect.suspend(() => {
      calls.push(input);
      return resendOutcome;
    }),
}));

const { reservationInviteeRpcHandlersOver } = await import(
  "./invitee-rpc-handlers"
);

const orderId = "synthetic-order";
const accessCookieName = getReservationAccessCookieName(orderId);

const reservationRecords = workspaceCacheTag(
  workspaceCacheTags.reservationRecords
);

const invalidating = <A>(value: A) =>
  Effect.gen(function* () {
    const cache = yield* CacheInvalidation;
    yield* cache.invalidate([reservationRecords]);
    return value;
  });

const emailKey = {
  id: reservationInviteeKeyIdSchema.make("synthetic-key"),
  passphrase: Redacted.make("synthetic-passphrase"),
  lookupSecret: Redacted.make(Buffer.alloc(32)),
};
const emailKeyDigest = { keyId: emailKey.id, digest: "synthetic-digest" };
const emailKeys = ReservationInviteeEmailKeys.of({
  active: emailKey,
  getById: () => Option.none(),
  digest: () => emailKeyDigest,
  digests: () => [emailKeyDigest],
});

// The mocked operations above read none of these services.
const invitationServices = Layer.mergeAll(
  Layer.succeed(WorkspaceDatabase, {
    get db(): never {
      throw new Error("Synthetic database outage");
    },
    transaction: () => Effect.die(new Error("Synthetic database outage")),
  }),
  Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
  Layer.mock(WorkspaceReservationRepository)({}),
  Layer.mock(WorkspaceReservationService)({}),
  Layer.mock(WithdrawalRepository)({}),
  Layer.mock(ReservationInvitees)({}),
  Layer.mock(ReservationInviteeNoticeWorker)({})
);

const reservationLayers = {
  authorization: Layer.mock(ReservationAuthorizationService)({}),
  invitationAdd: Layer.merge(
    invitationServices,
    Layer.succeed(ReservationInviteeEmailKeys, emailKeys)
  ),
  invitationResend: invitationServices,
};

const makeClient = () =>
  RpcTest.makeClient(ReservationInviteeRpcs, { flatten: true });

const run = (
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>
) =>
  Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(call(client))),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          reservationInviteeRpcHandlersOver(reservationLayers),
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
            cookie: `${accessCookieName}=synthetic-access; other=ignored`,
          })
        )
      )
    )
  );

const add = (client: Effect.Success<ReturnType<typeof makeClient>>) =>
  client("ReservationInvitees.add", {
    orderId,
    emails: [testEmailAddress("invitee-rpc-guest")],
  });

const resend = (client: Effect.Success<ReturnType<typeof makeClient>>) =>
  client("ReservationInvitees.resend", {
    orderId,
    inviteeId: "synthetic-invitee",
  });

beforeEach(() => {
  calls.length = 0;
});

test("adds invitees for the caller's locale and access cookie", async () => {
  addOutcome = invalidating({ added: 1 });
  expect(await run(add)).toEqual(
    Result.succeed({
      result: { status: "added", added: 1 },
      invalidated: [reservationRecords],
    })
  );
  expect(calls).toEqual([
    {
      orderId,
      locale: "cs-CZ",
      accessCookie: "synthetic-access",
      emails: [testEmailAddress("invitee-rpc-guest")],
    },
  ]);
});

test("passes an add refusal's reason through", async () => {
  addOutcome = Effect.fail(
    new InvitationAddRefused({ refusal: { reason: "capacity" } })
  );
  expect(await run(add)).toEqual(
    Result.succeed({
      result: { status: "refused", reason: "capacity" },
      invalidated: [],
    })
  );
});

test("reads a failed add as the invitation being unavailable", async () => {
  addOutcome = Effect.fail({ _tag: "SyntheticStorageError" });
  expect(await run(add)).toEqual(
    Result.fail(new ReservationInvitationUnavailable())
  );
});

test("resends an invitation and reports when the next may be sent", async () => {
  resendOutcome = invalidating({
    resendAvailableAt: Temporal.Instant.from("2026-09-10T08:05:00Z"),
  });
  expect(await run(resend)).toEqual(
    Result.succeed({
      result: { status: "sent", resendAvailableAt: "2026-09-10T08:05:00Z" },
      invalidated: [reservationRecords],
    })
  );
  expect(calls).toEqual([
    {
      orderId,
      locale: "cs-CZ",
      accessCookie: "synthetic-access",
      inviteeId: "synthetic-invitee",
    },
  ]);
});

test("answers a resend in cooldown with its retry time", async () => {
  resendOutcome = Effect.fail(
    new InvitationResendRefused({
      refusal: {
        reason: "cooldown",
        retryAt: Temporal.Instant.from("2026-09-10T08:05:00Z"),
      },
    })
  );
  expect(await run(resend)).toEqual(
    Result.succeed({
      result: { status: "cooldown", retryAt: "2026-09-10T08:05:00Z" },
      invalidated: [],
    })
  );
});

test("reads other resend refusals and failures as unavailable", async () => {
  for (const outcome of [
    Effect.fail(
      new InvitationResendRefused({ refusal: { reason: "not-found" } })
    ),
    Effect.fail({ _tag: "SyntheticStorageError" }),
  ]) {
    resendOutcome = outcome;
    expect(await run(resend)).toEqual(
      Result.fail(new ReservationInvitationUnavailable())
    );
  }
});
