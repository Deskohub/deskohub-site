import "server-only";

import { releaseGateForRequest } from "@/features/feature-flags/backend/release-gate.server";
import {
  QrPaymentsReleaseGate,
  qrPaymentsReleaseRunPolicy,
} from "./qr-payments-release-gate";

const qrPaymentsRequest = releaseGateForRequest(QrPaymentsReleaseGate, {
  operation: "checkout.qr-payments-enabled",
  ...qrPaymentsReleaseRunPolicy,
});

/** The QR payments gate backed by the request's one decision. */
export const QrPaymentsReleaseGateRequest = qrPaymentsRequest.layer;
