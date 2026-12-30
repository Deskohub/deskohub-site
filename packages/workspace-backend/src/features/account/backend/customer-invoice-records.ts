import type { DotyposCustomerId } from "@deskohub/dotypos";
import {
  type CustomerAccountAccessError,
  isCustomerAccountAccessDenial,
} from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type CorrectiveDocumentId,
  correctiveDocumentIdSchema,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Context, Data, Effect, Layer, Option, Schema } from "effect";
import { makeCorrectiveDocumentReads } from "../../accounting/corrective-document-reads";
import type { CorrectiveDocument } from "../../accounting/corrective-document-schema";
import { makeInvoiceReads } from "../../accounting/invoice-reads";
import type { Invoice } from "../../accounting/invoice-record";
import type { LinkedCustomerAccount } from "../customer-account";
import { CurrentCustomerAccount } from "./current-customer-account";
import { requireAccountActivity } from "./customer-account-activity";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";
import { requireLinkedCustomerAccount } from "./linked-customer-account";

/**
 * The session has no active account whose invoices it may see: signed out,
 * no linked Dotypos customer, a review account, or deletion pending.
 * `account` is the refusal, for callers that say why.
 */
export class CustomerInvoicesUnavailableError extends Data.TaggedError(
  "CustomerInvoicesUnavailableError"
)<{
  readonly account: CustomerAccountAccessError;
}> {}

/**
 * No invoice of the account's customer has this id, or, for its corrective
 * document, the invoice isn't cancelled.
 */
export class CustomerInvoiceNotFoundError extends Data.TaggedError(
  "CustomerInvoiceNotFoundError"
) {}

/** Which step failed; the only detail a load failure keeps or logs. */
export type CustomerInvoiceLoadFailureCode =
  | "account.authority"
  | "invoice.read"
  | "invoice.pdf"
  | "corrective-document.read"
  | "corrective-document.pdf";

/**
 * The account or its invoices couldn't be read. It keeps a fixed code, never
 * the database, decryption, or renderer cause.
 */
export class CustomerInvoicesLoadError extends Data.TaggedError(
  "CustomerInvoicesLoadError"
)<{
  readonly code: CustomerInvoiceLoadFailureCode;
}> {}

/**
 * Logs the step's fixed code and what failed, and fails with the code alone.
 * The caller gets no cause, so this line is the only one that has it.
 */
export const failCustomerInvoicesLoad = (
  code: CustomerInvoiceLoadFailureCode,
  cause?: unknown
) =>
  Effect.logError("Customer invoices could not be loaded", {
    failureCode: code,
    ...(cause !== undefined && { cause }),
  }).pipe(Effect.andThen(Effect.fail(new CustomerInvoicesLoadError({ code }))));

/**
 * Re-authorizes the session from its authoritative standing: the account's
 * linked Dotypos customer, re-reading its activity so a deletion request or
 * a removed login stops it.
 */
const authorizeCustomerInvoices = (
  links: Pick<CustomerAccountLinkRepository["Service"], "findActivityState">
): Effect.Effect<
  LinkedCustomerAccount,
  CustomerInvoicesUnavailableError | CustomerInvoicesLoadError,
  CurrentCustomerAccount
> =>
  requireLinkedCustomerAccount.pipe(
    Effect.tap((account) => requireAccountActivity(links, account.accountId)),
    Effect.catchTag(
      "CustomerAccountAccessError",
      (
        error
      ): Effect.Effect<
        never,
        CustomerInvoicesUnavailableError | CustomerInvoicesLoadError
      > =>
        isCustomerAccountAccessDenial(error)
          ? Effect.fail(
              new CustomerInvoicesUnavailableError({ account: error })
            )
          : failCustomerInvoicesLoad("account.authority", error)
    )
  );

type CustomerInvoiceFailure =
  | CustomerInvoicesUnavailableError
  | CustomerInvoicesLoadError;

interface ICustomerInvoiceRecords {
  /** The account's issued invoices, as the repository lists them. */
  readonly list: Effect.Effect<readonly Invoice[], CustomerInvoiceFailure>;
  /**
   * One of the account's invoices. Another customer's invoice, an unknown
   * id, and text that is no invoice id are all not found.
   */
  readonly find: (
    invoiceId: string
  ) => Effect.Effect<
    Invoice,
    CustomerInvoiceNotFoundError | CustomerInvoiceFailure
  >;
  /**
   * The corrective document that cancelled one of the account's invoices;
   * an invoice that isn't cancelled is not found too.
   */
  readonly correctiveDocument: (
    invoiceId: string
  ) => Effect.Effect<
    CorrectiveDocument,
    CustomerInvoiceNotFoundError | CustomerInvoiceFailure
  >;
  /**
   * One partial credit note issued against one of the account's invoices; an
   * unknown or foreign id is not found.
   */
  readonly partialCreditDocument: (
    invoiceId: string,
    creditNoteId: string
  ) => Effect.Effect<
    CorrectiveDocument,
    CustomerInvoiceNotFoundError | CustomerInvoiceFailure
  >;
}

interface CustomerInvoiceReads<InvoiceFailure, DocumentFailure> {
  readonly links: Pick<
    CustomerAccountLinkRepository["Service"],
    "findActivityState"
  >;
  readonly listForCustomer: (
    dotyposCustomerId: DotyposCustomerId
  ) => Effect.Effect<readonly Invoice[], InvoiceFailure>;
  readonly findForCustomer: (
    dotyposCustomerId: DotyposCustomerId,
    invoiceId: string
  ) => Effect.Effect<Invoice | null, InvoiceFailure>;
  readonly findCorrectiveDocument: (
    invoiceId: InvoiceId
  ) => Effect.Effect<CorrectiveDocument | null, DocumentFailure>;
  readonly findPartialCreditDocument?: (
    creditNoteId: CorrectiveDocumentId
  ) => Effect.Effect<CorrectiveDocument | null, DocumentFailure>;
}

/** The session's authorized invoice records over the given stored reads. */
export const makeCustomerInvoiceRecords = <InvoiceFailure, DocumentFailure>({
  links,
  listForCustomer,
  findForCustomer,
  findCorrectiveDocument,
  findPartialCreditDocument,
}: CustomerInvoiceReads<InvoiceFailure, DocumentFailure>) =>
  Effect.map(
    CurrentCustomerAccount,
    (currentAccount): ICustomerInvoiceRecords => {
      const authorize = authorizeCustomerInvoices(links).pipe(
        Effect.provideService(CurrentCustomerAccount, currentAccount)
      );

      const list = authorize.pipe(
        Effect.flatMap((account) =>
          listForCustomer(account.dotyposCustomerId).pipe(
            Effect.catch((cause) =>
              failCustomerInvoicesLoad("invoice.read", cause)
            )
          )
        ),
        Effect.withSpan("CustomerInvoiceRecords.list")
      );

      const find = Effect.fn("CustomerInvoiceRecords.find")(function* (
        invoiceId: string
      ) {
        const account = yield* authorize;
        const invoice = yield* findForCustomer(
          account.dotyposCustomerId,
          invoiceId
        ).pipe(
          Effect.catch((cause) =>
            failCustomerInvoicesLoad("invoice.read", cause)
          )
        );
        if (!invoice) return yield* new CustomerInvoiceNotFoundError();
        return invoice;
      });

      const correctiveDocument = Effect.fn(
        "CustomerInvoiceRecords.correctiveDocument"
      )(function* (invoiceId: string) {
        const invoice = yield* find(invoiceId);
        if (!invoice.cancellation) {
          return yield* new CustomerInvoiceNotFoundError();
        }
        const document = yield* findCorrectiveDocument(invoice.id).pipe(
          Effect.catch((cause) =>
            failCustomerInvoicesLoad("corrective-document.read", cause)
          )
        );
        // A cancellation always has its corrective document; a missing one
        // can't be served, so it fails like an unreadable one.
        if (!document) {
          return yield* failCustomerInvoicesLoad("corrective-document.read");
        }
        return document;
      });

      const partialCreditDocument = Effect.fn(
        "CustomerInvoiceRecords.partialCreditDocument"
      )(function* (invoiceId: string, creditNoteId: string) {
        const invoice = yield* find(invoiceId);
        const decodedId = Schema.decodeUnknownOption(
          correctiveDocumentIdSchema
        )(creditNoteId);
        if (
          Option.isNone(decodedId) ||
          !invoice.partialCredits.some(({ id }) => id === decodedId.value)
        ) {
          return yield* new CustomerInvoiceNotFoundError();
        }
        if (!findPartialCreditDocument) {
          return yield* failCustomerInvoicesLoad("corrective-document.read");
        }
        const document = yield* findPartialCreditDocument(decodedId.value).pipe(
          Effect.catch((cause) =>
            failCustomerInvoicesLoad("corrective-document.read", cause)
          )
        );
        if (!document) {
          return yield* failCustomerInvoicesLoad("corrective-document.read");
        }
        return document;
      });

      return { list, find, correctiveDocument, partialCreditDocument };
    }
  );

/**
 * A signed-in customer's own issued invoice records. Every operation
 * re-authorizes the session and reads only its customer's invoices.
 */
export class CustomerInvoiceRecords extends Context.Service<
  CustomerInvoiceRecords,
  ICustomerInvoiceRecords
>()("@deskohub/workspace-backend/account/CustomerInvoiceRecords") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const links = yield* CustomerAccountLinkRepository;
      const invoices = yield* makeInvoiceReads;
      const correctives = yield* makeCorrectiveDocumentReads;
      return yield* makeCustomerInvoiceRecords({
        links,
        listForCustomer: invoices.listForCustomer,
        findForCustomer: invoices.findForCustomer,
        findCorrectiveDocument: correctives.findForInvoice,
        findPartialCreditDocument: correctives.findPartialCredit,
      });
    })
  );
}
