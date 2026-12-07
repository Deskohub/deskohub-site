import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import {
  CallerAuthenticationUnavailable,
  CustomerInvoiceNotFound,
  CustomerInvoicesUnavailable,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect } from "effect";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");

let failure: { readonly _tag: string } = new CustomerInvoiceNotFound();
const remote = mock(() => Effect.fail(failure));
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { CustomerInvoiceServiceWithTransport } = await import(
  "./customer-invoice-transport.server"
);
const { CustomerInvoiceService } = await import("./customer-invoice.service");

const invoiceId = "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb23";
const overRpc = <A, E>(
  use: (service: typeof CustomerInvoiceService.Service) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    Effect.flatMap(CustomerInvoiceService, use).pipe(
      Effect.flip,
      Effect.provide(CustomerInvoiceServiceWithTransport),
      Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            WORKSPACE_ACCOUNT_TRANSPORT: "rpc",
          })
        )
      )
    )
  );

test("reads unavailable invoices as the account's refusal", async () => {
  failure = new CustomerInvoicesUnavailable({ reason: "unauthenticated" });
  remote.mockClear();
  const error = await overRpc((service) => service.list({ locale: "en-US" }));
  expect(error._tag).toBe("CustomerInvoicesUnavailableError");
  expect(remote).toHaveBeenCalledTimes(1);
});

test("reads an unavailable caller authority as a load failure", async () => {
  failure = new CallerAuthenticationUnavailable();
  const error = await overRpc((service) => service.list({ locale: "en-US" }));
  expect(error).toMatchObject({
    _tag: "CustomerInvoicesLoadError",
    code: "account.authority",
  });
});

test.each([
  ["invoice", "pdf"],
  ["corrective document", "correctiveDocumentPdf"],
] as const)("reads a missing %s as not found", async (_name, method) => {
  failure = new CustomerInvoiceNotFound();
  const error = await overRpc((service) => service[method](invoiceId));
  expect(error._tag).toBe("CustomerInvoiceNotFoundError");
});
