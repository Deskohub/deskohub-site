import assert from "node:assert/strict";
import { dispatchFixture } from "./dispatch-preview-e2e.test-utils.mjs";
import {
  firstCoverage,
  firstPublicationWorld,
  publishFirstPreview,
} from "./first-preview-publication.test-utils.mjs";
import { migrateRequestedPreview } from "./migrate-requested-preview.mjs";
import { migrationRequest } from "./migrate-requested-preview.test-utils.mjs";
import {
  attachStatusPublisher,
  publishFixture,
} from "./publish-preview-e2e-status.test-utils.mjs";
import { validationHarness } from "./review-installed-validation.test-utils.mjs";

/**
 * Provision an installed first-deployment preview and attach status readers
 * and publishers. Supports `"unmigrated"`, `"missing"`, `"label"`, `"running"`,
 * `"success"`, and `"failure"`.
 */
export async function installedStatusFixture(result = "success", { flows } = {}) {
  const world = firstPublicationWorld(1, {
    installed: true,
    ...(flows ? { flows } : {}),
  });
  const published = await publishFirstPreview(world);
  const coverage = await firstCoverage(world);
  const migrated = migrationRequest(
    coverage.sample.options,
    world.desired,
    world.journal
  );

  if (result !== "unmigrated") {
    assert.equal((await migrateRequestedPreview(migrated.options)).state, "migrated");
  }

  if (result === "missing" || result === "unmigrated") {
    const dispatched = await dispatchFixture(
      { ...coverage, migrated },
      world.journal
    );
    const fixture = attachStatusPublisher(
      dispatched,
      dispatched.sample.run.candidate.run
    );
    return { world, published, coverage, migrated, fixture };
  }

  const fixture = await publishFixture(
    result,
    { ...coverage, migrated },
    world.journal
  );
  return { world, published, coverage, migrated, fixture };
}

/**
 * Build strict read-only `reviewInstalledStatus` inputs from a status fixture
 * (exact installed coverage reader shape without `review`, with mandatory
 * read-only `migration` and `statusJournalToken`), while tracking PR reads,
 * coordinator sessions, provider calls, non-metadata writes, frontend probes,
 * and schema reads.
 */
export function statusReviewHarness(
  fixture,
  { bindingJournalToken, onCall, onProbe } = {}
) {
  const source = fixture.writer;
  const harness = validationHarness(source, {
    migrationSource: source.migration,
    bindingJournalToken,
    dispatchJournalToken: source.dispatchJournalToken,
    e2eWorkflowId: source.e2eWorkflowId,
    onCall,
    onProbe,
  });

  const input = (overrides = {}) => {
    const { review: _review, ...base } = harness.coverage({
      includeMigration: true,
    });
    return {
      ...base,
      statusJournalToken: source.statusJournalToken,
      ...overrides,
    };
  };

  return {
    calls: harness.calls,
    transport: harness.transport,
    resetCalls: harness.resetCalls,
    input,
  };
}
