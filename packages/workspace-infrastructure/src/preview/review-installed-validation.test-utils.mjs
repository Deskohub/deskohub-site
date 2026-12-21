import { expect } from "bun:test";
import { previewReviewHost } from "./review-preview-job.test-utils.mjs";
import { reviewInstalledPreviewJob } from "./review-installed-preview.mjs";
import { observeTransport, readerInput } from "./preview-review.test-utils.mjs";

const rawLeakPattern =
  /synthetic-|stub-|vercel\.app|postgres|projects\/|Bearer|dpl_|br-stub|authorization|private-cause/i;

export function readOnlyMigration(source) {
  return {
    plan: {
      plan_digest: source.plan.plan_digest,
      before_digest: source.plan.before_digest,
      after_digest: source.plan.after_digest,
    },
    accessToken: source.accessToken,
    readSchema: source.readSchema,
  };
}

/**
 * Build strict `reviewInstalledValidation` inputs from a `firstCoverage`,
 * `migrationRequest`, or `dispatchFixture` source while tracking PR reads,
 * coordinator sessions, provider calls, non-metadata writes, frontend GETs,
 * and schema reads.
 */
export function validationHarness(
  source,
  {
    connections,
    migrationSource,
    bindingJournalToken,
    dispatchJournalToken,
    e2eWorkflowId,
    onCall,
    onProbe,
  } = {}
) {
  const transport = observeTransport(source.request, onCall);
  const calls = { pull: 0, sessions: 0, requests: 0, probes: 0, schemaReads: 0 };

  const readPr = (...args) => {
    calls.pull += 1;
    return source.readPr(...args);
  };
  const connectCoordinator = (...args) => {
    calls.sessions += 1;
    return source.connectCoordinator(...args);
  };
  const request = (url, init) => {
    calls.requests += 1;
    return transport.request(url, init);
  };
  const sendFrontend = async (url, init) => {
    calls.probes += 1;
    const response = await source.sendFrontend(url, init);
    return onProbe ? onProbe(response, url, init) : response;
  };

  const trackedMigration = () => {
    if (!migrationSource) return undefined;
    const reader = readOnlyMigration(migrationSource);
    return {
      ...reader,
      readSchema: async (permission) => {
        calls.schemaReads += 1;
        return reader.readSchema(permission);
      },
    };
  };

  const base = () => {
    const readers = readerInput(source, { readPr, connectCoordinator, request });
    if (
      bindingJournalToken !== undefined &&
      !Object.hasOwn(readers, "bindingJournalToken")
    ) {
      readers.bindingJournalToken = bindingJournalToken;
    }
    return { ...readers, sendFrontend };
  };

  const migrationTarget = (overrides = {}) => ({
    review: "migration-target",
    ...base(),
    direct: connections.direct,
    pooled: connections.pooled,
    ...overrides,
  });

  const migrationConfirmation = (overrides = {}) => ({
    review: "migration-confirmation",
    ...base(),
    direct: connections.direct,
    pooled: connections.pooled,
    migration: trackedMigration(),
    ...overrides,
  });

  const coverage = ({ includeMigration = false, overrides = {} } = {}) => {
    const input = {
      review: "coverage",
      ...base(),
      dispatchJournalToken: dispatchJournalToken ?? source.dispatchJournalToken,
      e2eWorkflowId: e2eWorkflowId ?? source.e2eWorkflowId,
    };
    if (includeMigration) input.migration = trackedMigration();
    return { ...input, ...overrides };
  };

  const resetCalls = () => {
    calls.pull = 0;
    calls.sessions = 0;
    calls.requests = 0;
    calls.probes = 0;
    calls.schemaReads = 0;
  };

  return {
    calls,
    transport,
    resetCalls,
    migrationTarget,
    migrationConfirmation,
    coverage,
  };
}

export function expectCleanResult(result, expectedKeys) {
  expect(Object.keys(result).sort()).toEqual([...expectedKeys].sort());
  expect(JSON.stringify(result)).not.toMatch(rawLeakPattern);
}

export function expectRefusedResult(result, reason) {
  expect(result.state).toBe("refused");
  expectCleanResult(result, ["reason", "state"]);
  expect(typeof result.reason).toBe("string");
  expect(result.reason.length).toBeGreaterThan(0);
  if (reason !== undefined) expect(result.reason).toBe(reason);
}

export function expectZeroValidationIo(calls) {
  expect(calls).toEqual({
    pull: 0,
    sessions: 0,
    requests: 0,
    probes: 0,
    schemaReads: 0,
  });
}

// The host supplies the database clients separately from plain job settings.
export function validationHost(input) {
  const { direct, pooled, sendFrontend, migration, review, ...settings } = input;
  const { job, calls, drivers } = previewReviewHost("request", settings);
  const fields = { ...job, review };
  const host = { ...drivers, sendFrontend };
  if (migration) {
    const { readSchema, ...evidence } = migration;
    fields.migration = evidence;
    host.readSchema = readSchema;
  }
  if (review === "migration-target" || review === "migration-confirmation") Object.assign(host, { direct, pooled });
  return { job: fields, drivers: host, calls };
}

export async function inspectValidation(input) {
  const { job, drivers, calls } = validationHost(input);
  const result = await reviewInstalledPreviewJob(job, drivers);
  expect(calls.closed).toBe(calls.sessions);
  expect(calls.sessions).toBeGreaterThan(0);
  expect(calls.pull).toBeGreaterThan(0);
  return result;
}
