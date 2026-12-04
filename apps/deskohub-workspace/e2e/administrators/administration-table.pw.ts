import { equal } from "node:assert/strict";
import { Effect } from "effect";
import { runtimeTest as test } from "../playwright-checkout/runtime-fixtures";
import { waitForReactClickHandler } from "../react-handlers";
import { addRedaction } from "../redaction";
import { workspaceE2ETimeouts } from "../timeouts";
import { runAdministratorCase } from "./administrator-case";

test("updates a compiled administration table cell when its renderer changes", async ({
  baseURL,
  browser,
  environment,
  runEffect,
}) => {
  addRedaction(environment.VERCEL_AUTOMATION_BYPASS_SECRET);
  await runEffect(
    runAdministratorCase({
      baseURL,
      browser,
      bypassSecret: environment.VERCEL_AUTOMATION_BYPASS_SECRET,
      caseId: "administration-table-renderer",
      caseName: "administration table cell refresh",
      body: Effect.fn(function* (step, { origin, session }) {
        yield* step({
          execute: session.use(
            "open the synthetic table preview",
            async (page) => {
              await page.goto(
                new URL("/en-US/administration-table-preview", origin).href,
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
