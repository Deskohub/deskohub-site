import {
  AccountDataExportLoadFailed,
  AccountDataExportRpcs,
  AccountDataExportUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { ContainerAccountDataExportSources } from "./account-data-export-container-sources";
import {
  AccountDataExportLoadError,
  AccountDataExportRecords,
  AccountDataExportUnavailableError,
  authorizeAccountDataExport,
} from "./backend/account-data-export-records";
import { CustomerAccountLinkRepository } from "./backend/customer-account-link.repository";
import { rpcCurrentCustomerAccount } from "./backend/rpc-current-customer-account";

/** The RPC caller's account authority, read without any export section. */
const accountDataExportAuthority = Layer.mergeAll(
  rpcCurrentCustomerAccount,
  CustomerAccountLinkRepository.Default
);

/** The RPC caller's own export, re-authorized on every call. */
const accountDataExportRecords = AccountDataExportRecords.Default.pipe(
  Layer.provide(
    Layer.merge(accountDataExportAuthority, ContainerAccountDataExportSources)
  )
);

/**
 * The export's failures as their typed wire errors. Anything else, such as
 * records that couldn't be built, is a load failure of the account's
 * authority; nothing else crosses. A load error was logged, with its cause,
 * where the read failed.
 */
const orExportFailure = answerFailure(
  (error: { readonly _tag: string }) => {
    if (error instanceof AccountDataExportUnavailableError) {
      return new AccountDataExportUnavailable();
    }
    if (error instanceof AccountDataExportLoadError) {
      return new AccountDataExportLoadFailed({
        code: error.code,
        kind: error.kind,
      });
    }
    return new AccountDataExportLoadFailed({
      code: "account.authority",
      kind: "unreadable",
    });
  },
  (error) =>
    error instanceof AccountDataExportUnavailableError ||
    error instanceof AccountDataExportLoadError
);

export const AccountDataExportRpcHandlers = AccountDataExportRpcs.toLayer(
  AccountDataExportRpcs.of({
    "AccountDataExport.availability": () =>
      authorizeAccountDataExport.pipe(
        Effect.asVoid,
        Effect.provide(accountDataExportAuthority),
        orExportFailure
      ),
    "AccountDataExport.snapshot": () =>
      Effect.flatMap(
        AccountDataExportRecords,
        (records) => records.snapshot
      ).pipe(
        Effect.map(({ generatedAt, sections, documents }) => ({
          generatedAt: generatedAt.toString(),
          sections,
          documents,
        })),
        Effect.provide(accountDataExportRecords),
        orExportFailure
      ),
  })
);
