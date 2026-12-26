import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  AdminEmailNotFound,
  AdminEmailPublicationInvalid,
} from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import * as nextCache from "next/cache";
import { m } from "@/features/administration/i18n";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

const { access } = await mockAdministrationActionRequest({
  administrator: "email-library-rpc",
  referer: "https://deskohub.test/en-US/admin",
});

const updateTag = mock();
mock.module("next/cache", () => ({
  ...nextCache,
  updateTag,
  revalidatePath: mock(),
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
type LibraryClient = Pick<
  RpcClient,
  "createReusableEmail" | "writeReusableEmail"
>;

let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
type RemotePayload =
  | Parameters<LibraryClient["createReusableEmail"]>[0]
  | Parameters<LibraryClient["writeReusableEmail"]>[0];
const remoteCalls = mock((_payload: RemotePayload) => remoteResult);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: LibraryClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      createReusableEmail: (payload) =>
        Effect.suspend(() => remoteCalls(payload)),
      writeReusableEmail: (payload) =>
        Effect.suspend(() => remoteCalls(payload)),
    }),
}));

const { createReusableEmail, writeReusableEmail } = await import(
  "./email-library-actions"
);

const emailId = "019a7c1e-5b2d-7f3a-9c4e-2d8b6a1f0e37";
const draft = { purpose: "marketing", templateKey: "workspace" } as const;

beforeEach(() => {
  access.set("administrator");
  remoteCalls.mockClear();
  updateTag.mockClear();
});

describe("reusable email writes over the Workspace backend", () => {
  test("creates the email remotely and expires the tags it invalidated", async () => {
    remoteResult = Effect.succeed({
      result: { emailId },
      invalidated: ["workspace-cdn:all"],
    });

    await expect(
      createReusableEmail({ title: " Synthetic " })
    ).resolves.toEqual({ data: { emailId } });
    expect(remoteCalls).toHaveBeenCalledWith({ title: "Synthetic" });
    expect(updateTag).toHaveBeenCalledWith("workspace-cdn:all");
  });

  test("sends the draft encoded and returns the published version", async () => {
    remoteResult = Effect.succeed({
      result: { publishedVersion: 4 },
      invalidated: ["workspace-cdn:all"],
    });

    await expect(
      writeReusableEmail({ emailId, draft, publish: true })
    ).resolves.toEqual({ data: { publishedVersion: 4 } });
    expect(remoteCalls).toHaveBeenCalledWith({ emailId, draft, publish: true });
    expect(updateTag.mock.calls).toEqual([["workspace-cdn:all"]]);
  });

  test.each([
    [
      "a refused publication",
      new AdminEmailPublicationInvalid(),
      m.emailsLibraryPublicationInvalid({}, { locale: "en-US" }),
    ],
    [
      "a missing email",
      new AdminEmailNotFound(),
      m.emailsLibraryNotFound({}, { locale: "en-US" }),
    ],
  ])("words %s as the local failure", async (_case, failure, copy) => {
    remoteResult = Effect.fail(failure);

    await expect(
      writeReusableEmail({ emailId, draft, publish: true })
    ).resolves.toEqual({ serverError: copy });
  });

  test("refuses a website non-administrator before calling the backend", async () => {
    access.set("not-administrator");

    const result = await writeReusableEmail({ emailId, draft, publish: false });

    expect(result?.data).toBeUndefined();
    expect(remoteCalls).not.toHaveBeenCalled();
  });
});
