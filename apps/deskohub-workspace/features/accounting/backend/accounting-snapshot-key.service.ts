import { AccountingSnapshotKeyService as SharedAccountingSnapshotKeyService } from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";
import { Effect, Layer } from "effect";

export type {
  AccountingSnapshotKey,
  IAccountingSnapshotKeyService,
} from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";
export { AccountingSnapshotKeyError } from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";

export class AccountingSnapshotKeyService extends SharedAccountingSnapshotKeyService {
  static Default = Layer.unwrap(
    Effect.promise(async () => {
      const { makeAccountingSnapshotKeyLayer } = await import(
        "./accounting-snapshot-key-provider.server"
      );
      return makeAccountingSnapshotKeyLayer();
    })
  );
}
