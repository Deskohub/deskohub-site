"use server";

import { Layer, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import { passActionInputSchema } from "./pass-action-input";
import { PassChangeRefused } from "./pass-change-records";
import { describePassChangeRefusal } from "./pass-change-refusal";
import {
  changeAdministrationPass,
  changeAdministrationPassFromBackend,
} from "./pass-change-transport.server";

const action = defineAdministrationAction(
  {
    operation: "administration.change-pass",
    change: (input, { locale }) =>
      administrationRpcChange("AdminPasses.changePass", { ...input, locale }),
    schema: Schema.toStandardSchemaV1(passActionInputSchema),
    logInput: false,
    failureCopy: {
      timeout: m.administrationActionTimedOut,
      unexpected: m.administrationActionFailedUnexpectedly,
    },
    capabilities: Layer.empty,
    installed: (input, { locale }, client) =>
      changeAdministrationPassFromBackend(client, locale, input),
    revalidates: ({ requestId, change }) => [
      administrationHref("/[locale]/admin/passes"),
      administrationHref("/[locale]/admin/passes/[passId]", {
        passId: change._tag === "grant" ? requestId : change.passId,
      }),
    ],
    publicFailure: (cause, locale) =>
      cause instanceof PassChangeRefused
        ? describePassChangeRefusal(cause.reason, locale)
        : m.passActionsUnavailable({}, { locale }),
  },
  (input, { locale }) => changeAdministrationPass(locale, input)
);

export const submitPassAction: typeof action = async (...args) => {
  return await action(...args);
};
