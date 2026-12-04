import { equal } from "node:assert/strict";
import { Effect } from "effect";
import { resolveWorkspaceE2ESessionSigningSecret } from "../account/seeded-session";
import { runtimeTest as test } from "../playwright-checkout/runtime-fixtures";
import { waitForReactClickHandler } from "../react-handlers";
import { addRedaction } from "../redaction";
import { workspaceE2ETimeouts } from "../timeouts";
import { runAdministratorCase } from "./administrator-case";
import { makeWorkspaceE2EAdministrationIdentities } from "./identities";

test("updates a compiled administration table cell when its renderer changes", async ({
  baseURL,
  browser,
  environment,
  runContext,
  runEffect,
}) => {
  const caseId = "administration-table-renderer";
  const identities = makeWorkspaceE2EAdministrationIdentities<"atr-admin">({
    ownerId: caseId,
    runId: runContext.runId,
    secret: resolveWorkspaceE2ESessionSigningSecret(environment),
  });
  addRedaction(environment.VERCEL_AUTOMATION_BYPASS_SECRET);
  await runEffect(
    runAdministratorCase({
      baseURL,
      browser,
      bypassSecret: environment.VERCEL_AUTOMATION_BYPASS_SECRET,
      caseId,
      caseName: "administration table cell refresh",
      body: Effect.fn(function* (step, { origin, session }) {
        yield* step({
          execute: Effect.gen(function* () {
            const administrator = yield* identities.seed("atr-admin", [
              "administrator",
            ]);
            yield* identities.signIn(administrator, { origin, session });
          }),
          id: "sign-in-seeded-administrator",
          timeoutMs: workspaceE2ETimeouts.datasource,
        });
        yield* step({
          execute: session.use(
            "open the synthetic table preview",
            async (page) => {
              await page.goto(
                new URL("/en-US/admin/table-preview", origin).href,
                {
                  timeout: workspaceE2ETimeouts.browserNavigation,
                  waitUntil: "commit",
                }
              );
            }
          ),
          id: "open-administration-table-preview",
          timeoutMs: workspaceE2ETimeouts.browserNavigation,
        });
        yield* step({
          execute: session.use("reserve the synthetic desk", async (page) => {
            const reserve = page.getByRole("button", {
              exact: true,
              name: "Reserve desk",
            });
            const cells = page
              .getByRole("table", { name: "Desks" })
              .getByRole("cell");
            await waitForReactClickHandler(page, reserve);
            equal(await cells.nth(1).textContent(), "Available");
            await reserve.click({
              timeout: workspaceE2ETimeouts.browserAction,
            });
            await cells
              .nth(1)
              .filter({ hasText: /^Reserved$/ })
              .waitFor({
                timeout: workspaceE2ETimeouts.browserAction,
              });
            equal(await cells.nth(1).textContent(), "Reserved");
          }),
          id: "refresh-desk-status-cell",
          timeoutMs: workspaceE2ETimeouts.browserAction,
        });
      }),
    })
  );
});
