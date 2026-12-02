import "@/shared/polyfills/temporal";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { ReservationInvoiceUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { BotDetectedError } from "@/shared/backend/bot-protection/bot-protection.service";
import { BotProtectionServiceMock } from "@/shared/backend/bot-protection/bot-protection.service.mock";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

await mockWorkspaceActionRequest();

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  protectedReservationReadsBackend: Effect.succeed({
    transport: "rpc",
    preview: undefined,
  }),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type InvoiceClient = Pick<RpcClient, "manageReservationInvoice">;

let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const remoteCalls = mock(
  (_payload: Parameters<InvoiceClient["manageReservationInvoice"]>[0]) =>
    remoteResult
);
const policies = mock(
  (_policy: Parameters<typeof rpcModule.withWorkspaceRpcClient>[3]) => {}
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: InvoiceClient) => Effect.Effect<unknown, unknown>,
    policy: Parameters<typeof rpcModule.withWorkspaceRpcClient>[3]
  ) => {
    policies(policy);
    return run({
      manageReservationInvoice: (payload) =>
        Effect.suspend(() => remoteCalls(payload)),
    });
  },
}));

const { processPostOrderInvoiceRequest } = await import(
  "./post-order-invoice-request"
);

const orderId = workspaceReservationIdSchema.make("SYNTHETIC-ORDER-ID");
const address = {
  line1: "Synthetic street 1",
  city: "Prague",
  postalCode: "100 00",
  country: "CZ",
};

// The website's own invoice service must stay unused over RPC.
const localInvoices = Layer.effect(
  ReservationInvoiceService,
  Effect.die(new Error("Local invoice service used over RPC"))
);

const manage = (
  request: Parameters<typeof processPostOrderInvoiceRequest>[0],
  verifyHuman: () => Effect.Effect<void, BotDetectedError> = () => Effect.void
) =>
  Effect.runPromise(
    Effect.result(
      processPostOrderInvoiceRequest(request, localInvoices).pipe(
        Effect.provide(BotProtectionServiceMock({ verifyHuman }))
      )
    )
  );

beforeEach(() => {
  remoteCalls.mockClear();
  policies.mockClear();
});

describe("post-order invoice management over the Workspace backend", () => {
  test("creates the invoice remotely under the protected reservation policy", async () => {
    remoteResult = Effect.succeed({ status: "created", delivered: true });

    const result = await manage({
      locale: "en-US",
      orderId,
      operation: "create",
      address,
    });

    expect(result).toMatchObject({
      success: { status: "created", delivered: true },
    });
    expect(remoteCalls).toHaveBeenCalledWith({
      operation: "create",
      orderId,
      address,
    });
    expect(policies).toHaveBeenCalledWith("protected-reservation");
  });

  test("resends the invoice remotely", async () => {
    remoteResult = Effect.succeed({ status: "resent" });

    const result = await manage({
      locale: "en-US",
      orderId,
      operation: "resend",
    });

    expect(result).toMatchObject({ success: { status: "resent" } });
    expect(remoteCalls).toHaveBeenCalledWith({ operation: "resend", orderId });
  });

  test("passes a backend refusal on as the request's failure", async () => {
    remoteResult = Effect.fail(new ReservationInvoiceUnavailable());

    const result = await manage({
      locale: "en-US",
      orderId,
      operation: "resend",
    });

    expect(result).toMatchObject({
      failure: { _tag: "ReservationInvoiceUnavailable" },
    });
  });

  test("calls no backend for a detected bot", async () => {
    await manage({ locale: "en-US", orderId, operation: "resend" }, () =>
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
