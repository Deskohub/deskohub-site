// A proof already bound to this exact record needs no historical read.
// Only read-only verification of older evidence may cross ledger writes.
// The caller pins the live approval and generation throughout the operation.
import { verifyApprovalContinuity } from "./approval-continuity.mjs";

export async function publishedApprovalCovers(readers, approval, fromGeneration, toGeneration) {
  if (!approval || !fromGeneration || !toGeneration) return false;
  return fromGeneration === toGeneration || await verifyApprovalContinuity({
    approval, fromGeneration, toGeneration,
    accessToken: readers.approvalAccessToken, request: readers.request,
  });
}
