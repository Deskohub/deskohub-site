import { expect } from "bun:test";
import {
  AccountPageRpcHandlers,
  CallerContextLive,
  PassesRpcHandlers,
  RequireCustomerLive,
  ReservationPricingRpcHandlers,
  SavedCardsRpcHandlers,
} from "@deskohub/workspace-backend";
import { makeRecordingAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { ContainerAccountReaders } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { onlyReleased } from "@deskohub/workspace-backend/features/feature-flags/backend/fixed-release-switches.test-utils";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import {
  AccountPageRpcs,
  PassesRpcs,
  ReservationPricingRpcs,
  SavedCardsRpcs,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { type WorkspaceRpcPath, workspaceRpcOptions } from "./rpc-options";

const orderId = "0198c1a2-61c4-7e64-83f3-b3b69dc0dac5";

/** A valid request for every saved-card method, so only its host refuses it. */
const savedCardRequests: Readonly<Record<string, unknown>> = {
  "SavedCards.list": null,
  "SavedCards.startEnrollment": { requestId: orderId },
  "SavedCards.startReplacement": { orderId, requestId: orderId },
  "SavedCards.verifyReplacement": { orderId: "dhswap012345abcdef" },
  "SavedCards.settleEnrollment": {
    orderId: "dhcard012345abcdef",
    exit: "return",
  },
  "SavedCards.remove": { contractId: "dh000000000001" },
  "SavedCards.checkoutCards": { payState: "test.a.b.c" },
};
const savedCardCalls = [...SavedCardsRpcs.requests.keys()].map(
  (tag) => [tag, savedCardRequests[tag], "AccountAccessRefused"] as const
);

/**
 * One read of each guarded kind and every saved-card method, with the error
 * its contract refuses with.
 */
const guardedReads = [
  ["Account.agentSession", null, "AccountAccessRefused"],
  ["Passes.coworkBookingPasses", {}, "PassesUnavailable"],
  ["Passes.entryPackGiftSignIn", { secret: "synthetic" }, "PassesUnavailable"],
  [
    "ReservationPricing.advertisedPrices",
    { requests: [{ locale: "en-US", reservation: { kind: "cowork" } }] },
    "ReservationPricingUnavailable",
  ],
  ...savedCardCalls,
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
      group: AccountPageRpcs.merge(
        PassesRpcs,
        ReservationPricingRpcs,
        SavedCardsRpcs
      ),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          AccountPageRpcHandlers,
          PassesRpcHandlers,
          ReservationPricingRpcHandlers,
          SavedCardsRpcHandlers,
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
    /** An ordinary host asks who a saved-card method acts for: nobody here. */
    expectSavedCardsAnswered: async (
      ...host: [Handler, WorkspaceRpcPath, Readonly<Record<string, string>>]
    ) => {
      for (const call of savedCardCalls) {
        const [tag] = call;
        const before = sessionReads;
        const ownState = tag === "SavedCards.checkoutCards";
        expect(await ask(...host, call), tag).toMatchObject({
          _tag: "Failure",
          cause: [
            {
              _tag: "Fail",
              error: ownState
                ? { _tag: "PayStateRejected" }
                : { _tag: "AccountAccessRefused", reason: "unauthenticated" },
            },
          ],
        });
        // The Pay state is opened before anyone asks whose cards may pay.
        if (!ownState) expect(sessionReads, tag).toBeGreaterThan(before);
      }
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
          cause: [
            {
              _tag: "Fail",
              error: {
                _tag: error,
                ...(error === "AccountAccessRefused" && {
                  reason: "unavailable",
                }),
              },
            },
          ],
        });
      }
      expect(sessionReads).toBe(before);
      expect(database.statements).toEqual([]);
    },
  };
};
