"use server";

import { Layer, Schema } from "effect";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { passActionInputSchema } from "./pass-action-input";
import { PassChangeRefused } from "./pass-change-records";
import { changeAdministrationPass } from "./pass-change-transport.server";

const action = defineAdministrationAction(
  {
    operation: "administration.change-pass",
    schema: Schema.toStandardSchemaV1(passActionInputSchema),
    logInput: false,
    failureCopy: {
      timeout: m.administrationActionTimedOut,
      unexpected: m.administrationActionFailedUnexpectedly,
    },
    capabilities: Layer.empty,
    revalidates: ({ requestId, change }) => [
      administrationHref("/[locale]/admin/passes"),
      administrationHref("/[locale]/admin/passes/[passId]", {
        passId: change._tag === "grant" ? requestId : change.passId,
      }),
    ],
    publicFailure: (cause, locale) => {
      if (!(cause instanceof PassChangeRefused))
        return m.passActionsUnavailable({}, { locale });
      switch (cause.reason) {
        case "invalid-validity":
          return m.passActionsInvalidValidity({}, { locale });
        case "refund-limit":
          return m.passActionsRefundLimit({}, { locale });
        case "first-use":
          return m.passActionsFirstUse({}, { locale });
        case "pending-claims":
          return m.passActionsPendingClaims({}, { locale });
        case "pending-change":
          return m.passActionsPendingChange({}, { locale });
        case "holder-unavailable":
          return m.passActionsHolderUnavailable({}, { locale });
        case "capacity":
          return m.passActionsCapacity({}, { locale });
        case "successor-present":
          return m.passActionsSuccessorPresent({}, { locale });
        default:
          return m.passActionsChanged({}, { locale });
      }
    },
  },
  (input, { locale }) => changeAdministrationPass(locale, input)
);

export const submitPassAction: typeof action = async (...args) => {
  return await action(...args);
};
