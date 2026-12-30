import "server-only";

import { defaultLocale } from "@deskohub/i18n/locale-routing";
import {
  CustomerInvoiceNotFoundError,
  CustomerInvoiceRecords,
  type CustomerInvoicesLoadError,
  CustomerInvoicesUnavailableError,
  failCustomerInvoicesLoad,
} from "@deskohub/workspace-backend/features/account/backend/customer-invoice-records";
import { correctiveDocumentSchema } from "@deskohub/workspace-backend/features/accounting/corrective-document-schema";
import { invoiceRecordSchema } from "@deskohub/workspace-backend/features/accounting/invoice-record-schema";
import {
  CustomerInvoiceNotFound,
  CustomerInvoicesLoadFailed,
  CustomerInvoicesUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import {
  CustomerAccountAccessError,
  isCustomerAccountAccessDenial,
} from "@/features/account/customer-account";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { accountBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { accountFailure } from "./account-transport.server";
import { CustomerInvoiceService } from "./customer-invoice.service";

/**
 * The backend's answer as the local records fail. A refused caller or
 * account is unavailable; a transport or other failure couldn't read the
 * account's authority.
 */
const refusalFailure = (error: {
  readonly _tag: string;
}): Effect.Effect<
  never,
  CustomerInvoicesUnavailableError | CustomerInvoicesLoadError
> => {
  if (error instanceof CustomerInvoicesLoadFailed) {
    return failCustomerInvoicesLoad(error.code);
  }
  const account =
    error instanceof CustomerInvoicesUnavailable
      ? new CustomerAccountAccessError({
          reason: error.reason,
          linkReason: error.linkReason,
        })
      : accountFailure(error);
  return isCustomerAccountAccessDenial(account)
    ? Effect.fail(new CustomerInvoicesUnavailableError({ account }))
    : failCustomerInvoicesLoad("account.authority");
};

/** A document's answer: the refusals, or another customer's or no invoice. */
const documentFailure = (error: {
  readonly _tag: string;
}): Effect.Effect<
  never,
  | CustomerInvoiceNotFoundError
  | CustomerInvoicesUnavailableError
  | CustomerInvoicesLoadError
> =>
  error instanceof CustomerInvoiceNotFound
    ? Effect.fail(new CustomerInvoiceNotFoundError())
    : refusalFailure(error);

/**
 * The signed-in customer's records from the Workspace backend, which
 * authorizes every call. The records don't depend on the locale.
 */
const remoteCustomerInvoiceRecords = (
  preview: Effect.Success<typeof accountBackend>["preview"]
) => {
  const call = <A>(
    use: Parameters<
      typeof withWorkspaceRpcClient<A, { readonly _tag: string }>
    >[2]
  ) =>
    Effect.flatMap(currentRequestHeaders, (headers) =>
      withWorkspaceRpcClient(
        RequestCaller.customer(headers, defaultLocale),
        preview,
        use,
        "protected-reservation"
      )
    );

  const decodeInvoice = Schema.decodeUnknownEffect(invoiceRecordSchema);
  const decodeCorrectiveDocument = Schema.decodeUnknownEffect(
    correctiveDocumentSchema,
    { onExcessProperty: "error" }
  );

  return CustomerInvoiceRecords.of({
    list: call((client) => client.customerInvoices()).pipe(
      Effect.catch(refusalFailure),
      Effect.flatMap((invoices) =>
        Effect.forEach(invoices, (invoice) => decodeInvoice(invoice)).pipe(
          Effect.catch(() => failCustomerInvoicesLoad("invoice.read"))
        )
      )
    ),
    find: (invoiceId) =>
      call((client) => client.customerInvoice({ invoiceId })).pipe(
        Effect.catch(documentFailure),
        Effect.flatMap((invoice) =>
          decodeInvoice(invoice).pipe(
            Effect.catch(() => failCustomerInvoicesLoad("invoice.read"))
          )
        )
      ),
    correctiveDocument: (invoiceId) =>
      call((client) => client.customerCorrectiveDocument({ invoiceId })).pipe(
        Effect.catch(documentFailure),
        Effect.flatMap((document) =>
          decodeCorrectiveDocument(document).pipe(
            Effect.catch(() =>
              failCustomerInvoicesLoad("corrective-document.read")
            )
          )
        )
      ),
    partialCreditDocument: (invoiceId, creditNoteId) =>
      call((client) =>
        client.customerPartialCreditDocument({ invoiceId, creditNoteId })
      ).pipe(
        Effect.catch(documentFailure),
        Effect.flatMap((document) =>
          decodeCorrectiveDocument(document).pipe(
            Effect.catch(() =>
              failCustomerInvoicesLoad("corrective-document.read")
            )
          )
        )
      ),
  });
};

/**
 * The account's invoice service over `WORKSPACE_ACCOUNT_TRANSPORT`: the
 * website's own database locally, else the Workspace backend's records,
 * rendered here either way.
 */
export const CustomerInvoiceServiceWithTransport = Layer.unwrap(
  Effect.map(accountBackend, ({ transport, preview }) =>
    transport === "local"
      ? CustomerInvoiceService.Live
      : CustomerInvoiceService.FromRecords.pipe(
          Layer.provide(
            Layer.succeed(
              CustomerInvoiceRecords,
              remoteCustomerInvoiceRecords(preview)
            )
          )
        )
  )
);
