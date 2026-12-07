import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { ReservationInvitationUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { getReservationAccessCookieName } from "@/features/reservation/backend/reservation-access-cookie";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationInviteeIdSchema } from "@/features/reservation-invitees/reservation-invitee";

let transport: "local" | "rpc" = "rpc";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  reservationInviteesBackend: Effect.sync(() => ({
    transport,
    preview: undefined,
  })),
}));

const orderId = workspaceReservationIdSchema.make("synthetic-order");
const inviteeId = reservationInviteeIdSchema.make("synthetic-invitee");
const email = testEmailAddress("invitee-transport-guest");

// Local calls run over services this test substitutes.
const { ReservationAuthorizationService } = await import(
  "@/features/reservation/backend/reservation-authorization.service"
);
const originalAuthorization = ReservationAuthorizationService.Live;
ReservationAuthorizationService.Live = Layer.mock(
  ReservationAuthorizationService
)({});
const cookiesModule = await import("@/shared/backend/utils/request-cookies");
mock.module("@/shared/backend/utils/request-cookies", () => ({
  ...cookiesModule,
  getRequestCookies: Effect.succeed({
    get: (name: string) =>
      name === getReservationAccessCookieName(orderId)
        ? { name, value: "synthetic-access" }
        : undefined,
  }),
}));

const localCalls: unknown[] = [];
const local =
  (name: string) =>
  <A>(answer: A) =>
  <I>(input: I) =>
    Effect.sync(() => {
      localCalls.push({ name, input });
      return answer;
    });
const addModule = await import("./add-reservation-invitees");
mock.module("./add-reservation-invitees", () => ({
  ...addModule,
  addReservationInviteesServices: Layer.empty,
  addAuthorizedReservationInvitees: local("addAuthorizedReservationInvitees")({
    added: 1,
  }),
}));
const resendModule = await import("./resend-reservation-invitation");
mock.module("./resend-reservation-invitation", () => ({
  ...resendModule,
  resendReservationInvitationServices: Layer.empty,
  resendAuthorizedReservationInvitation: local(
    "resendAuthorizedReservationInvitation"
  )({ resendAvailableAt: Temporal.Instant.from("2026-09-10T08:05:00Z") }),
}));

const expiredTags: string[] = [];
const cacheModule = await import("@/shared/backend/cache-invalidation");
mock.module("@/shared/backend/cache-invalidation", () => ({
  ...cacheModule,
  expireCacheTag: (tag: string) =>
    Effect.sync(() => {
      expiredTags.push(tag);
    }),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type InviteesClient = Pick<
  RpcClient,
  "addReservationInvitees" | "resendReservationInvitation"
>;
const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const answer =
  (name: string) =>
  <P>(payload: P) => {
    remoteCalls.push({ name, payload });
    return remoteResult;
  };
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: InviteesClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      addReservationInvitees: answer("addReservationInvitees"),
      resendReservationInvitation: answer("resendReservationInvitation"),
    }),
}));

const requestContext = await import(
  "@/shared/backend/workspace-request-context"
);
mock.module("@/shared/backend/workspace-request-context", () => ({
  ...requestContext,
  currentRequestHeaders: Effect.succeed(new Headers()),
}));

const { addInviteesWithTransport, resendInvitationWithTransport } =
  await import("./reservation-invitee-transport.server");

afterAll(() => {
  ReservationAuthorizationService.Live = originalAuthorization;
});

beforeEach(() => {
  localCalls.length = 0;
  remoteCalls.length = 0;
  expiredTags.length = 0;
});

describe("reservation invitees over the Workspace backend", () => {
  beforeEach(() => {
    transport = "rpc";
  });

  test("adds invitees remotely and expires the invalidated tags", async () => {
    remoteResult = Effect.succeed({
      result: { status: "added", added: 1 },
      invalidated: ["workspace-reservation-records"],
    });

    expect(
      await Effect.runPromise(
        addInviteesWithTransport({ orderId, emails: [email], locale: "cs-CZ" })
      )
    ).toEqual({ status: "added", added: 1 });
    expect(remoteCalls).toEqual([
      {
        name: "addReservationInvitees",
        payload: { orderId, emails: [email] },
      },
    ]);
    expect(expiredTags).toEqual(["workspace-reservation-records"]);
    expect(localCalls).toEqual([]);
  });

  test("resends an invitation remotely", async () => {
    remoteResult = Effect.succeed({
      result: { status: "cooldown", retryAt: "2026-09-10T08:05:00Z" },
      invalidated: [],
    });

    expect(
      await Effect.runPromise(
        resendInvitationWithTransport({ orderId, inviteeId, locale: "en-US" })
      )
    ).toEqual({ status: "cooldown", retryAt: "2026-09-10T08:05:00Z" });
    expect(remoteCalls).toEqual([
      {
        name: "resendReservationInvitation",
        payload: { orderId, inviteeId },
      },
    ]);
    expect(expiredTags).toEqual([]);
  });

  test("answers a remote failure as failed", async () => {
    remoteResult = Effect.fail(new ReservationInvitationUnavailable());

    expect(
      await Effect.runPromise(
        addInviteesWithTransport({ orderId, emails: [email], locale: "cs-CZ" })
      )
    ).toEqual({ status: "failed" });
    expect(
      await Effect.runPromise(
        resendInvitationWithTransport({ orderId, inviteeId, locale: "cs-CZ" })
      )
    ).toEqual({ status: "failed" });
  });
});

describe("reservation invitees in process", () => {
  beforeEach(() => {
    transport = "local";
  });

  test("adds and resends locally with the order's access cookie", async () => {
    expect(
      await Effect.runPromise(
        addInviteesWithTransport({ orderId, emails: [email], locale: "cs-CZ" })
      )
    ).toEqual({ status: "added", added: 1 });
    expect(
      await Effect.runPromise(
        resendInvitationWithTransport({ orderId, inviteeId, locale: "cs-CZ" })
      )
    ).toEqual({ status: "sent", resendAvailableAt: "2026-09-10T08:05:00Z" });

    expect(localCalls).toEqual([
      {
        name: "addAuthorizedReservationInvitees",
        input: {
          orderId,
          emails: [email],
          locale: "cs-CZ",
          accessCookie: "synthetic-access",
        },
      },
      {
        name: "resendAuthorizedReservationInvitation",
        input: {
          orderId,
          inviteeId,
          locale: "cs-CZ",
          accessCookie: "synthetic-access",
        },
      },
    ]);
    expect(remoteCalls).toEqual([]);
  });
});
