import { expect } from "bun:test";
import {
  AccountPageRpcHandlers,
  CallerContextLive,
  RequireCustomerLive,
} from "@deskohub/workspace-backend";
import {
  type WorkspaceRpcPath,
  workspaceRpcOptions,
} from "@deskohub/workspace-backend/application-rpc-options";
import { makeRecordingAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { ContainerAccountReaders } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { onlyReleased } from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import { PassesRpcHandlers } from "@deskohub/workspace-backend/features/passes/passes-rpc-handlers";
import { ReservationPricingRpcHandlers } from "@deskohub/workspace-backend/features/reservation/pricing-rpc-handlers";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { collectQueuePublications } from "@deskohub/workspace-backend/shared/backend/queue/collected-queue-publisher";
import {
  AccountPageRpcs,
  PassesRpcs,
  ReservationPricingRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { RpcSerialization, RpcServer } from "effect/rpc";

/** One read of each guarded kind, with the error its contract refuses with. */
const guardedReads = [
  ["Account.agentSession", null, "AccountAccessRefused"],
  ["Passes.coworkBookingPasses", {}, "PassesUnavailable"],
  ["Passes.entryPackGiftSignIn", { secret: "synthetic" }, "PassesUnavailable"],
  [
    "ReservationPricing.advertisedPrices",
    { requests: [{ locale: "en-US", reservation: { kind: "cowork" } }] },
    "ReservationPricingUnavailable",
  ],
] as const;

type Handler = (request: Request) => Promise<Response>;

/**
 * The real guarded handlers over recorded sessions and queries. Only the
 * routes that mount them say what their host is.
 */
export const guardedCustomerReads = async () => {
  const database = await makeRecordingWorkspaceDatabase();
  let sessionReads = 0;
  const services = Layer.mergeAll(
    database.layer,
    makeRecordingAdvisoryLock().layer,
    collectQueuePublications([]),
    Layer.mock(ReviewAccounts)({
      isReviewAccount: () => Effect.succeed(false),
    }),
    Layer.succeed(ContainerAccountReaders, null),
    Layer.succeed(WorkspaceSessionAuthority, {
      getSession: async () => {
        sessionReads += 1;
        return null;
      },
    }),
    onlyReleased()
  );
  const routes = (path: WorkspaceRpcPath) =>
    RpcServer.layerHttp({
      ...workspaceRpcOptions,
      path,
      group: AccountPageRpcs.merge(PassesRpcs, ReservationPricingRpcs),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          AccountPageRpcHandlers,
          PassesRpcHandlers,
          ReservationPricingRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          RpcSerialization.layerJson
        )
      ),
      Layer.provide(services)
    );

  const ask = async (
    handler: Handler,
    path: WorkspaceRpcPath,
    headers: Readonly<Record<string, string>>,
    [tag, payload]: readonly [string, unknown, ...unknown[]]
  ) => {
    const response = await handler(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({
          _tag: "Request",
          id: "1",
          tag,
          payload,
          headers: [
            ["x-deskohub-correlation-id", crypto.randomUUID()],
            ["x-deskohub-locale", "en-US"],
            ["cookie", "__Secure-better-auth.session_token=synthetic"],
          ],
        }),
      })
    );
    expect(response.status).toBe(200);
    const [answer] = await response.json();
    return answer.exit;
  };

  return {
    routes,
    /** An admitted host reads the caller's own session. */
    expectAnswered: async (
      ...host: [Handler, WorkspaceRpcPath, Readonly<Record<string, string>>]
    ) => {
      const before = sessionReads;
      expect(await ask(...host, guardedReads[0])).toEqual({
        _tag: "Success",
        value: "signed-out",
      });
      expect(sessionReads).toBe(before + 1);
    },
    /** A refused host answers in each contract's own error and reads nothing. */
    expectRefused: async (
      ...host: [Handler, WorkspaceRpcPath, Readonly<Record<string, string>>]
    ) => {
      const before = sessionReads;
      for (const read of guardedReads) {
        const [tag, , error] = read;
        expect(await ask(...host, read), tag).toMatchObject({
          _tag: "Failure",
          cause: [{ _tag: "Fail", error: { _tag: error } }],
        });
      }
      expect(sessionReads).toBe(before);
      expect(database.statements).toEqual([]);
    },
  };
};
