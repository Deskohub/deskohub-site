import type { AdministrationReservationWithdrawalType } from "@deskohub/workspace-admin-api";
import { reservationWithdrawalRefundBasis } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import {
  type ContractWithdrawal,
  withdrawalSettlementSteps,
  withdrawalStepDoneAt,
} from "../withdrawal/backend/withdrawal.repository";
import { getWithdrawalSettlementStatus } from "../withdrawal/backend/withdrawal-settlement-status";

export const toAdministrationWithdrawal = (
  withdrawal: ContractWithdrawal
): AdministrationReservationWithdrawalType => ({
  submittedAt: withdrawal.submittedAt.toString(),
  paidAmount: withdrawal.paidAmount,
  refundAmount: withdrawal.refundAmount,
  refundBasis: reservationWithdrawalRefundBasis(withdrawal.refundBasis),
  settlement: getWithdrawalSettlementStatus(withdrawal).settlement,
  steps: withdrawalSettlementSteps.map((step) => {
    const doneAt = withdrawalStepDoneAt(withdrawal, step);
    const { attempts, failureCode, retryAt } = withdrawal.stepRetries[step];
    const unfinishedStatus = failureCode ? "failed" : "pending";
    return {
      step,
      status: doneAt ? "done" : unfinishedStatus,
      doneAt: doneAt?.toString() ?? null,
      attempts,
      failureCode: doneAt ? null : failureCode,
      retryAt: !doneAt && retryAt ? retryAt.toString() : null,
    };
  }),
});
