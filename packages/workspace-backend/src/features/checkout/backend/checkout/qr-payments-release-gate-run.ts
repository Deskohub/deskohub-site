import { releaseGateForRun } from "../../../feature-flags/backend/release-gate-run";
import {
  QrPaymentsReleaseGate,
  qrPaymentsReleaseRunPolicy,
} from "./qr-payments-release-gate";

/** `qr_payments` for request handlers served outside Next.js. */
export const QrPaymentsReleaseGateForRun = releaseGateForRun(
  QrPaymentsReleaseGate,
  qrPaymentsReleaseRunPolicy
);
