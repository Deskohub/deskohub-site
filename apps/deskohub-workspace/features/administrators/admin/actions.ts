"use server";

import { Predicate } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { administrationHref } from "@/features/administration/administration-href";
import { m } from "@/features/administration/i18n";
import type { WorkspaceActionFailureCopy } from "@/shared/backend/workspace-action";
import { AdministratorRoster } from "../backend/administrator-roster.service";
import {
  grantAdministratorRemotely,
  grantAdministrator as grantRosterAdministrator,
  revokeAdministratorRemotely,
  revokeAdministrator as revokeRosterAdministrator,
} from "../backend/administrator-roster-transport.server";
import { defineAdministrationAction } from "../server/administration-request.server";
import {
  grantAdministratorStandardSchema,
  revokeAdministratorStandardSchema,
} from "./contracts";

const administratorsPath = () => [
  administrationHref("/[locale]/admin/administrators"),
];

const failureCopy: WorkspaceActionFailureCopy = {
  timeout: m.administratorsActionTimedOut,
  unexpected: m.administratorsActionFailedUnexpectedly,
};

const grantAdministratorAction = defineAdministrationAction(
  {
    operation: "administrators.grant",
    change: (input) =>
      administrationRpcChange("AdminAccess.grantAdministrator", input),
    schema: grantAdministratorStandardSchema,
    logInput: false,
    failureCopy,
    // A missing grant and every other failure read as the operation failing.
    fallback: m.administratorsGrantFailed,
    capabilities: AdministratorRoster.Live,
    installed: (input, _context, client) =>
      grantAdministratorRemotely(client, input.email),
    publicFailure: (cause, locale) => {
      if (Predicate.isTagged(cause, "AdministratorAccountNotFoundError")) {
        return m.administratorsGrantAccountNotFound({}, { locale });
      }
      if (Predicate.isTagged(cause, "AdministratorReviewAccountError")) {
        return m.administratorsGrantReviewAccount({}, { locale });
      }
      return undefined;
    },
    revalidates: administratorsPath,
  },
  (input, { locale }) => grantRosterAdministrator(locale, input.email)
);

export const grantAdministrator: typeof grantAdministratorAction = async (
  ...args: Parameters<typeof grantAdministratorAction>
) => {
  "use server";
  return await grantAdministratorAction(...args);
};

const revokeAdministratorAction = defineAdministrationAction(
  {
    operation: "administrators.revoke",
    change: (input) =>
      administrationRpcChange("AdminAccess.revokeAdministrator", input),
    schema: revokeAdministratorStandardSchema,
    failureCopy,
    fallback: m.administratorsRevokeFailed,
    capabilities: AdministratorRoster.Live,
    installed: (input, _context, client) =>
      revokeAdministratorRemotely(client, input.accountId),
    publicFailure: (cause, locale) =>
      Predicate.isTagged(cause, "AdministratorSelfRevocationError")
        ? m.administratorsRevokeSelf({}, { locale })
        : undefined,
    revalidates: administratorsPath,
  },
  (input, { locale }) => revokeRosterAdministrator(locale, input.accountId)
);

export const revokeAdministrator: typeof revokeAdministratorAction = async (
  ...args: Parameters<typeof revokeAdministratorAction>
) => {
  "use server";
  return await revokeAdministratorAction(...args);
};
