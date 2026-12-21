import { expect } from "bun:test";
import { observeTransport, readerInput } from "./preview-review.test-utils.mjs";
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
  const transport = observeTransport(source.request, onCall);
  const calls = { pull: 0, sessions: 0, requests: 0, probes: 0 };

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

  const input = {
    ...readerInput(source, { readPr, connectCoordinator, request }),
    database: databasePin(world.database),
    sendFrontend,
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
