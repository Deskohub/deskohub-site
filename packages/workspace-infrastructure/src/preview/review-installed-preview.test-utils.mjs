import { expect } from "bun:test";
import { observeInstalledReview } from "./preview-review.test-utils.mjs";
import { previewReviewHost } from "./review-preview-job.test-utils.mjs";
import { migrationSample } from "./verify-preview-migration.test-utils.mjs";

const rawLeakPattern =
  /synthetic-|stub-|vercel\.app|postgres|projects\/|Bearer|dpl_|br-stub|authorization/i;

const observedKeys = Object.freeze([
  "flows",
  "generation",
  "head_sha",
  "pr_number",
  "run_e2e",
  "state",
]);

/** Pick only the independent 3-field plain database pin. */
export function databasePin(database) {
  return {
    secretId: database.secretId,
    version: database.version,
    endpoint: database.endpoint,
  };
}

/**
 * Build the exact strict input for `reviewInstalledPreview` from a
 * `firstPublicationWorld` (installed, standalone, or prepublication) and
 * track every PR read, coordinator session, provider call, non-metadata write,
 * and frontend GET.
 */
export function installedReviewFixture(
  world,
  {
    bindingJournalToken = "synthetic-prepub-binding-reader",
    onCall,
    onProbe,
    overrides = {},
  } = {}
) {
  const provisioned = world.publication.provisioned;
  const fallbackSendFrontend = async () => {
    throw new Error("unexpected frontend probe before publication");
  };
  const baseRun = provisioned ?? {
    options: {
      ...world.options,
      bindingJournalToken,
      sendFrontend: fallbackSendFrontend,
    },
  };
  const sample = migrationSample(baseRun, world.pr, world.journal);
  const source = Object.hasOwn(sample.options, "bindingJournalToken")
    ? sample.options
    : { ...sample.options, bindingJournalToken };
  const { readers, calls, transport } = observeInstalledReview(source, { onCall, onProbe });
  const input = {
    ...readers(),
    database: databasePin(world.database),
    ...overrides,
  };

  return { input, calls, transport };
}

// Exercise the real session and synchronous GitHub readers with local drivers.
export function installedReviewHost(fixture) {
  const { sendFrontend, ...settings } = fixture.input;
  const { job, drivers, calls } = previewReviewHost("request", settings);
  return {
    job: { ...job, review: "installed" },
    drivers: { ...drivers, sendFrontend },
    calls,
  };
}

export function expectObservedShape(result, expected) {
  expect(result).toEqual({
    state: "observed",
    ...expected,
    generation: result.generation,
  });
  expect(Object.keys(result).sort()).toEqual([...observedKeys]);
  expect(typeof result.generation).toBe("string");
  expect(result.generation.length).toBeGreaterThan(0);
  expect(JSON.stringify(result)).not.toMatch(rawLeakPattern);
}

export function expectSkippedShape(result) {
  expect(result).toEqual({ state: "skipped", reason: "no-demand" });
  expect(Object.keys(result).sort()).toEqual(["reason", "state"]);
  expect(JSON.stringify(result)).not.toMatch(rawLeakPattern);
}

export function expectRefusedShape(result, reason) {
  expect(result.state).toBe("refused");
  expect(Object.keys(result).sort()).toEqual(["reason", "state"]);
  expect(typeof result.reason).toBe("string");
  expect(result.reason.length).toBeGreaterThan(0);
  if (reason !== undefined) expect(result.reason).toBe(reason);
  expect(JSON.stringify(result)).not.toMatch(rawLeakPattern);
}

export function expectZeroIo(calls) {
  expect(calls).toEqual({ pull: 0, sessions: 0, requests: 0, probes: 0 });
}
