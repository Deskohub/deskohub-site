export {
  type ContractWithdrawal,
  toContractWithdrawal,
  type WithdrawalSettlementStep,
  withdrawalSettlementSteps,
  withdrawalStepDoneAt,
} from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";

import { WithdrawalRepository as Capability } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export class WithdrawalRepository extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
