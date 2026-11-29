import { expect, test } from "bun:test";
import { administrationHref } from "@/features/administration/administration-href";
import { cliAuthenticationApprovalPath } from "./cli-authentication.service";

test("the backend's CLI approval path is the approval page", () => {
  expect(cliAuthenticationApprovalPath).toBe(
    administrationHref("/[locale]/admin/cli/authenticate")
  );
});
