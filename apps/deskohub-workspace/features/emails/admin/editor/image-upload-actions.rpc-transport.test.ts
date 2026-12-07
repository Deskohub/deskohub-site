import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  AdminEmailImageUploadUnavailable,
  BackendUnavailable,
  CallerForbidden,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { m } from "@/features/administration/i18n";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

const { access } = await mockAdministrationActionRequest({
  administrator: "email-image-upload-rpc",
  referer: "https://deskohub.test/en-US/admin",
});

const localLayer = mock(() => Effect.die("local transport not expected"));
const imagesModule = await import(
  "@/features/email-campaigns/backend/campaign-image.service"
);
mock.module(
  "@/features/email-campaigns/backend/campaign-image.service",
  () => ({
    ...imagesModule,
    CampaignImageServiceLive: Layer.effectDiscard(Effect.suspend(localLayer)),
  })
);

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

let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const remoteCalls = mock(() => remoteResult);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (
      client: Pick<RpcClient, "authorizeEmailImageUpload">
    ) => Effect.Effect<unknown, unknown>
  ) => run({ authorizeEmailImageUpload: () => Effect.suspend(remoteCalls) }),
}));

const authorization = {
  url: "https://api.cloudinary.test/v1_1/cloud/image/upload",
  fields: { signature: "fake-upload-signature" },
  publicId: "email-campaigns/preview/4f1c0b9e",
};
const uploadFailed = m.emailsEditorImageUploadFailed({}, { locale: "en-US" });

const { authorizeEmailImageUpload } = await import("./image-upload-actions");

beforeEach(() => {
  access.set("administrator");
  remoteCalls.mockClear();
});

describe("authorizeEmailImageUpload over the Workspace backend", () => {
  test("returns the backend's signed upload without signing locally", async () => {
    remoteResult = Effect.succeed(authorization);

    await expect(authorizeEmailImageUpload()).resolves.toEqual({
      data: authorization,
    });
    expect(remoteCalls).toHaveBeenCalledTimes(1);
    expect(localLayer).not.toHaveBeenCalled();
  });

  test.each([
    ["a refused administrator", new CallerForbidden()],
    ["a signed-out caller", new CallerUnauthenticated()],
    ["an unavailable signer", new AdminEmailImageUploadUnavailable()],
    ["an unreachable backend", new BackendUnavailable({ reason: "protocol" })],
  ])("words %s as the upload failure", async (_case, failure) => {
    remoteResult = Effect.fail(failure);

    await expect(authorizeEmailImageUpload()).resolves.toEqual({
      serverError: uploadFailed,
    });
  });

  test("refuses a website non-administrator before calling the backend", async () => {
    access.set("not-administrator");

    const result = await authorizeEmailImageUpload();

    expect(result?.data).toBeUndefined();
    expect(remoteCalls).not.toHaveBeenCalled();
  });
});
