import {
  type AccountingSnapshotKeyId,
  accountingSnapshotKeyIdSchema,
  accountingSnapshotKeySetting,
} from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import { Config, Context, Data, Effect, Layer } from "effect";

export class AccountingSnapshotKeyError extends Data.TaggedError(
  "AccountingSnapshotKeyError"
)<{
  readonly keyId: string;
  readonly message: string;
}> {}

export interface AccountingSnapshotKey {
  readonly id: AccountingSnapshotKeyId;
  readonly secret: string;
}

export interface IAccountingSnapshotKeyService {
  readonly getActive: Effect.Effect<
    AccountingSnapshotKey,
    AccountingSnapshotKeyError
  >;
  readonly getById: (
    keyId: AccountingSnapshotKeyId
  ) => Effect.Effect<AccountingSnapshotKey, AccountingSnapshotKeyError>;
}

const readKey = (id: AccountingSnapshotKeyId) =>
  Config.NonEmptyString(accountingSnapshotKeySetting(id)).pipe(
    Effect.map((secret) => ({ id, secret })),
    Effect.mapError(
      () =>
        new AccountingSnapshotKeyError({
          keyId: id,
          message: "Accounting snapshot key is unavailable or invalid.",
        })
    )
  );

const configuredAccountingSnapshotKeys: IAccountingSnapshotKeyService = {
  getActive: Config.schema(
    accountingSnapshotKeyIdSchema,
    "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID"
  ).pipe(
    Effect.mapError(
      () =>
        new AccountingSnapshotKeyError({
          keyId: "",
          message:
            "Active accounting snapshot key ID is unavailable or invalid.",
        })
    ),
    Effect.flatMap(readKey)
  ),
  getById: readKey,
};

export class AccountingSnapshotKeyService extends Context.Service<
  AccountingSnapshotKeyService,
  IAccountingSnapshotKeyService
>()("@deskohub-workspace/accounting/AccountingSnapshotKeyService") {
  /** The keys `ACCOUNTING_DOCUMENT_SNAPSHOT_*` configures, read on each use. */
  static Default = Layer.sync(this, () => configuredAccountingSnapshotKeys);
}
