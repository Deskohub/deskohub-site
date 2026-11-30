import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import {
  AdministrationInstant,
  AdministrationProviderCredentialId,
  AdministrationStandaloneAccessCodeAttemptId,
  AdministrationStandaloneAccessCodeName,
  AdministrationStandaloneAccessCodePin,
} from "@deskohub/workspace-admin-api";
import {
  BackendUnavailable,
  CallerForbidden,
  StandaloneAccessCodeUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { m } from "@/features/administration/i18n";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

const { access } = await mockAdministrationActionRequest({
  administrator: "fixture-operator",
});

const localLayer = mock(() => Effect.die("local transport not expected"));
const accessCodesModule = await import("@/features/access-codes");
mock.module("@/features/access-codes", () => ({
  ...accessCodesModule,
  StandaloneAccessCodeAdministration: Object.assign(
    class extends accessCodesModule.StandaloneAccessCodeAdministration {},
    { Live: Layer.effectDiscard(Effect.suspend(localLayer)) }
  ),
}));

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

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type CreateCall = Parameters<RpcClient["createStandaloneAccessCode"]>[0];

const remoteCalls: CreateCall[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (
      client: Pick<RpcClient, "createStandaloneAccessCode">
    ) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      createStandaloneAccessCode: (payload) => {
        remoteCalls.push(payload);
        return remoteResult;
      },
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const attemptId = Schema.decodeSync(
  AdministrationStandaloneAccessCodeAttemptId
)("01980000-0000-7000-8000-000000000042");

const validInput = {
  attemptId,
  name: "Booth A",
  startsAt: "2026-09-10T10:00",
  endsAt: "2026-09-10T12:00",
};

const createdOutcome = {
  outcome: "created" as const,
  attemptId,
  providerCredentialId: Schema.decodeSync(AdministrationProviderCredentialId)(
    "fixture-pin-id"
  ),
  name: Schema.decodeSync(AdministrationStandaloneAccessCodeName)("Booth A"),
  startsAt: "2026-09-10T10:00",
  endsAt: "2026-09-10T12:00",
  issuedAt: AdministrationInstant.make("2026-09-10T09:00:00.000Z"),
  pin: Schema.decodeSync(AdministrationStandaloneAccessCodePin)("7654321"),
};

const { createStandaloneAccessCode } = await import("./actions");

describe("createStandaloneAccessCode over the Workspace backend", () => {
  test("sends only the request and returns the backend's answer", async () => {
    access.set("administrator");
    remoteCalls.length = 0;
    remoteResult = Effect.succeed({
      result: {
        status: "succeeded",
        outcome: createdOutcome,
      },
      invalidated: [],
    });

    await expect(createStandaloneAccessCode(validInput)).resolves.toEqual({
      data: { status: "succeeded", outcome: createdOutcome },
    });
    expect(remoteCalls).toEqual([validInput]);
    expect(localLayer).not.toHaveBeenCalled();
  });

  test("passes a creation failure through as data", async () => {
    remoteResult = Effect.succeed({
      result: {
        status: "failed",
        outcome: { outcome: "rejected" },
      },
      invalidated: [],
    });

    await expect(createStandaloneAccessCode(validInput)).resolves.toEqual({
      data: { status: "failed", outcome: { outcome: "rejected" } },
    });
  });

  test("words a backend refusal of the administrator as sign-in required", async () => {
    remoteResult = Effect.fail(new CallerForbidden());

    await expect(createStandaloneAccessCode(validInput)).resolves.toEqual({
      serverError: m.accessCodesAuthenticationRequired({}, { locale: "en-US" }),
    });
  });

  test("words the backend's unavailable answer like a local defect", async () => {
    remoteResult = Effect.fail(new StandaloneAccessCodeUnavailable());

    await expect(createStandaloneAccessCode(validInput)).resolves.toEqual({
      serverError: m.accessCodesActionFailedUnexpectedly(
        {},
        { locale: "en-US" }
      ),
    });
  });

  test("keeps the generic failure copy when the backend is unreachable", async () => {
    remoteResult = Effect.fail(new BackendUnavailable({ reason: "protocol" }));

    await expect(createStandaloneAccessCode(validInput)).resolves.toEqual({
      serverError: m.accessCodesCreateFailed({}, { locale: "en-US" }),
    });
  });

  test("never calls the backend for a non-administrator", async () => {
    access.set("customer");
    remoteCalls.length = 0;

    const result = await createStandaloneAccessCode(validInput);
    expect(remoteCalls).toHaveLength(0);
    expect(result).not.toHaveProperty("data");
    access.set("administrator");
  });
});
