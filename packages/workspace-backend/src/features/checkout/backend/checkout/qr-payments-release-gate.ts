import { ReleaseGate } from "../../../feature-flags/backend/release-gate";
import type { ReleaseGateRunPolicy } from "../../../feature-flags/backend/release-gate-run";

/**
 * `qr_payments`: Fio QR bank transfer payments for eligible public
 * reservations. Next.js request code provides the request's one decision
 * (`QrPaymentsReleaseGateRequest` in `public-reservation-payment-account.ts`);
 * request code served outside Next.js provides `QrPaymentsReleaseGateForRun`
 * (`qr-payments-release-gate-run.ts`).
 */
export class QrPaymentsReleaseGate extends ReleaseGate<QrPaymentsReleaseGate>()(
  "@deskohub-workspace/checkout/QrPaymentsReleaseGate",
  "qr_payments"
) {}

/**
 * Any run failure, including a defect or a runtime that cannot start,
 * withholds QR payments so checkout falls back to card.
 */
export const qrPaymentsReleaseRunPolicy = {
  whenRunFails: "close",
  failureCode: "qr_payments_feature_flag_unavailable",
} as const satisfies ReleaseGateRunPolicy;
