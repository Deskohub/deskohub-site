import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { ContactSubmissionUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import type { ContactFormValues } from "@/features/contact/schemas/contact";
import { m } from "@/features/i18n";
import { BotDetectedError } from "@/shared/backend/bot-protection/bot-protection.service";
import { BotProtectionServiceMock } from "@/shared/backend/bot-protection/bot-protection.service.mock";

mock.module("server-only", () => ({}));

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  contactBackend: Effect.succeed({ transport: "rpc", preview: undefined }),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type ContactClient = Pick<RpcClient, "submitContact">;

let remoteResult: Effect.Effect<void, unknown> = Effect.void;
const remoteCalls = mock(
  (_payload: Parameters<ContactClient["submitContact"]>[0]) => remoteResult
);
const callers = mock(
  (_caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0]) => {}
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: ContactClient) => Effect.Effect<unknown, unknown>
  ) => {
    callers(caller);
    return run({
      submitContact: (payload) => Effect.suspend(() => remoteCalls(payload)),
    });
  },
}));

const { ContactService } = await import(
  "@/features/contact/backend/contact.service"
);
const { processContactSubmission } = await import("./contact");

const values: ContactFormValues = {
  name: "Synthetic Customer",
  email: testEmailAddress("contact-rpc-transport"),
  phone: "+420 777 777 777",
  message: "Please contact me about a workspace reservation.",
};

// The website's own delivery must stay unused over RPC.
const localDelivery = Layer.effect(
  ContactService,
  Effect.die(new Error("Local contact delivery used over RPC"))
);

const submit = (
  submittedValues: ContactFormValues,
  verifyHuman: () => Effect.Effect<void, BotDetectedError> = () => Effect.void
) =>
  Effect.runPromise(
    processContactSubmission(
      { locale: "de-DE", submittedValues },
      localDelivery
    ).pipe(Effect.provide(BotProtectionServiceMock({ verifyHuman })))
  );

beforeEach(() => {
  remoteResult = Effect.void;
  remoteCalls.mockClear();
  callers.mockClear();
});

describe("contact submissions over the Workspace backend", () => {
  test("delivers the validated submission as the caller's locale", async () => {
    await expect(submit(values)).resolves.toEqual({
      status: "success",
      message: m.contactSuccessMessage({}, { locale: "de-DE" }),
    });
    expect(remoteCalls).toHaveBeenCalledWith(values);
    expect(callers.mock.calls[0]?.[0]).toMatchObject({ locale: "de-DE" });
  });

  test("words a backend failure as the local delivery failure", async () => {
    remoteResult = Effect.fail(new ContactSubmissionUnavailable());

    await expect(submit(values)).resolves.toEqual({
      status: "error",
      message: m.contactEmailSendError({}, { locale: "de-DE" }),
      values,
    });
  });

  test("calls no backend for an invalid submission", async () => {
    const result = await submit({ ...values, message: "short" });

    expect(result.status).toBe("error");
    expect(remoteCalls).not.toHaveBeenCalled();
  });

  test("calls no backend for a detected bot", async () => {
    await submit(values, () =>
      Effect.fail(
        new BotDetectedError({
          message: "Automated request detected",
          reason: "unverified_bot",
        })
      )
    );

    expect(remoteCalls).not.toHaveBeenCalled();
  });
});
