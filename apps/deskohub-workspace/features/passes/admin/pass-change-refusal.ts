import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import type { PassChangeRefused } from "./pass-change-records";

export type PassChangeRefusalReason = PassChangeRefused["reason"];

const messages = {
  "not-found": m.passActionsChanged,
  changed: m.passActionsChanged,
  provider: m.passActionsChanged,
  "pending-change": m.passActionsPendingChange,
  "successor-present": m.passActionsSuccessorPresent,
  "overlapping-pass": m.passActionsOverlappingPass,
  "invalid-validity": m.passActionsInvalidValidity,
  "refund-limit": m.passActionsRefundLimit,
  "first-use": m.passActionsFirstUse,
  "pending-claims": m.passActionsPendingClaims,
  "holder-unavailable": m.passActionsHolderUnavailable,
  capacity: m.passActionsCapacity,
} satisfies Record<PassChangeRefusalReason, typeof m.passActionsChanged>;

/** Why a pass can't change, as the operator reads it before or after asking. */
export const describePassChangeRefusal = (
  reason: PassChangeRefusalReason,
  locale: Locale
) => messages[reason]({}, { locale });
