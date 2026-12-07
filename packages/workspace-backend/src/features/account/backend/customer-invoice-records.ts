import {
  type CustomerAccountAccessError,
  isCustomerAccountAccessDenial,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { eq } from "drizzle-orm";
import { Context, Data, Effect, Layer } from "effect";
import { correctiveDocuments } from "../../../db/schema";
import { sealedCorrectiveDocuments } from "../../accounting/corrective-document-reads";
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

/** Logs the step's fixed code, never its cause, and fails with it. */
export const failCustomerInvoicesLoad = (
  code: CustomerInvoiceLoadFailureCode
) =>
  Effect.logError("Customer invoices could not be loaded", {
    failureCode: code,
  }).pipe(Effect.andThen(Effect.fail(new CustomerInvoicesLoadError({ code }))));

/**
 * Re-authorizes the session from its authoritative standing: the account's
 * linked Dotypos customer, re-reading its activity so a deletion request or
 * a removed login stops it.
 */
export const authorizeCustomerInvoices = (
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
          : failCustomerInvoicesLoad("account.authority")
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
}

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
      const currentAccount = yield* CurrentCustomerAccount;
      const links = yield* CustomerAccountLinkRepository;
      const invoices = yield* makeInvoiceReads;
      const correctives = yield* sealedCorrectiveDocuments;
      const authorize = authorizeCustomerInvoices(links).pipe(
        Effect.provideService(CurrentCustomerAccount, currentAccount)
      );

      const list = authorize.pipe(
        Effect.flatMap((account) =>
          invoices
            .listForCustomer(account.dotyposCustomerId)
            .pipe(Effect.catch(() => failCustomerInvoicesLoad("invoice.read")))
        ),
        Effect.withSpan("CustomerInvoiceRecords.list")
      );

      const find = Effect.fn("CustomerInvoiceRecords.find")(function* (
        invoiceId: string
      ) {
        const account = yield* authorize;
        const invoice = yield* invoices
          .findForCustomer(account.dotyposCustomerId, invoiceId)
          .pipe(Effect.catch(() => failCustomerInvoicesLoad("invoice.read")));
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
        const opened = yield* correctives
          .open({
            reference: { type: "invoiceId", id: invoice.id },
            where: eq(correctiveDocuments.cancelledInvoiceId, invoice.id),
          })
          .pipe(
            Effect.catch(() =>
              failCustomerInvoicesLoad("corrective-document.read")
            )
          );
        // A cancellation always has its corrective document; a missing one
        // can't be served, so it fails like an unreadable one.
        if (!opened) {
          return yield* failCustomerInvoicesLoad("corrective-document.read");
        }
        return opened.value;
      });

      return {
        list,
        find,
        correctiveDocument,
      } satisfies ICustomerInvoiceRecords;
    })
  );
}
