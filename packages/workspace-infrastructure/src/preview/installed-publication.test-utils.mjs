import assert from "node:assert/strict";
import { installedSandbox } from "./installed-preview.test-utils.mjs";
import { createInstalledPreview } from "./create-requested-foundation.mjs";
import { migrationSample } from "./verify-preview-migration.test-utils.mjs";

export function installedPublication() {
  const { suite, sandbox, forPr } = installedSandbox();
  const publish = async (number) => {
    const run = forPr(number);
    const ready = await createInstalledPreview(run.options);
    assert.equal(ready.state, "publishing-configured");
    const { recordAccess, authorizeRecord, ...controller } = run.options;
    const bindingJournalToken = recordAccess.bindingJournalToken;
    const sample = migrationSample(
      { ...run, options: { ...controller, bindingJournalToken } },
      suite.world.prs.get(number)
    );
    return {
      ...sample,
      record: run.record,
      secret: () => sandbox.sandbox.secrets.get(run.record.identity.name),
    };
  };
  return { suite, sandbox, publish };
}
