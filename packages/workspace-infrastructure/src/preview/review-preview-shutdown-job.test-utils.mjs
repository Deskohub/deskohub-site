// Test-only host builders and flat-output assertions for `reviewPreviewShutdownJob`.
// Reuses `previewReviewHost` and the existing phase-scoped reader pickers so
// tests exercise the real coordinator session check, read-only transports, and
// underlying controllers without duplicating controller internals.
import assert from "node:assert/strict";
import {
  assertSafeCleanupStepOutput,
  deploymentStepReaderInput,
  registryStepReaderInput,
  releaseStepReaderInput,
} from "./inspect-cleanup-step.test-utils.mjs";
import {
  assertSafeDeliveryStepOutput,
  deliveryStepReaderInput,
} from "./inspect-delivery-step.test-utils.mjs";
import {
  closureReaderInput,
  observeClosureTransport,
  openShutdownReaderInput,
  observeTransport,
} from "./preview-review.test-utils.mjs";
import { openDrainReaderInput } from "./plan-preview-drain.test-utils.mjs";
import { reviewPreviewShutdownJob } from "./review-preview-shutdown-job.mjs";
import { previewReviewHost } from "./review-preview-job.test-utils.mjs";

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-pr-|br-stub|policy_etag|closed_at|observed_at|before_digest|after_digest|approval_digest|marker_generation|marker_digest|cleanup_digest|secret-in-error|wp-[0-9a-f]{6}-|sha256:/i;

const stageCallbacks = Object.freeze({
  admission: [],
  drain: ["verifyPublishersStopped"],
  queues: ["verifyPublishersStopped"],
  delivery: ["verifyPublishersStopped"],
  registry: ["verifyPublishersStopped", "verifyRegistryUnused"],
  deployments: [
    "verifyPublishersStopped",
    "verifyRegistryUnused",
    "verifyFrontendUnused",
  ],
  release: [
    "verifyPublishersStopped",
    "verifyRegistryUnused",
    "verifyFrontendUnused",
    "readBranchSettings",
    "verifyExternalCleanup",
  ],
});

const queueStepReaderInput = (source, overrides = {}) => {
  const picked = {
    journalAccessToken: source.journalAccessToken,
    verifyPublishersStopped: source.verifyPublishersStopped,
  };
  if (Object.hasOwn(source, "changeAccessToken")) {
    picked.changeAccessToken = source.changeAccessToken;
  }
  if (Object.hasOwn(source, "progressAccessToken")) {
    picked.progressAccessToken = source.progressAccessToken;
  }
  if (Object.hasOwn(source, "bindingJournalToken")) {
    picked.bindingJournalToken = source.bindingJournalToken;
  }
  return closureReaderInput(source, { ...picked, ...overrides });
};

const stagePickers = Object.freeze({
  admission: openShutdownReaderInput,
  drain: openDrainReaderInput,
  queues: queueStepReaderInput,
  delivery: deliveryStepReaderInput,
  registry: registryStepReaderInput,
  deployments: deploymentStepReaderInput,
  release: releaseStepReaderInput,
});

export function assertSafeShutdownReviewOutput(choice, result) {
  assert.equal(typeof result, "object");
  assert.notEqual(result, null);
  assert.equal(leakPattern.test(JSON.stringify(result)), false);
  if (result.state === "refused") {
    assert.deepEqual(Object.keys(result).sort(), ["reason", "state"]);
    assert.equal(typeof result.reason, "string");
    assert.ok(result.reason.length > 0);
    return;
  }
  if (choice === "admission" || choice === "drain") {
    const keys = result.state === "retire-queue-grant" ? ["state", "topic"] :
      ["unknown", "wait", "alert"].includes(result.state) ? ["reason", "state"] : ["state"];
    assert.deepEqual(Object.keys(result).sort(), keys);
    return;
  }
  if (choice === "queues") {
    const expected =
      result.state === "unknown" || result.state === "alert"
        ? ["reason", "state"]
        : result.state === "wait"
          ? ["database", "merged", "reason", "state"]
          : result.state === "review-delivery"
            ? ["database", "merged", "state"]
            : result.state === "remove-next-queue" ||
                result.state === "finish-queue-marker"
              ? ["database", "merged", "state", "topic"]
              : null;
    assert.notEqual(expected, null, `unexpected queue state: ${result.state}`);
    assert.deepEqual(Object.keys(result).sort(), expected);
    return;
  }
  if (choice === "delivery") {
    assertSafeDeliveryStepOutput(result);
    return;
  }
  assertSafeCleanupStepOutput(result);
}

/**
 * Build the exact plain job input and trusted stage drivers for one shutdown
 * review choice through `previewReviewHost`, wrapping transport and callbacks
 * to assert read-only execution and zero unexpected calls.
 */
export function shutdownReviewHost(choice, source, { onRead } = {}) {
  const callbacks = stageCallbacks[choice];
  const watch =
    ["admission", "drain", "deployments", "release"].includes(choice)
      ? observeTransport
      : observeClosureTransport;
  const transport = watch(source.request, onRead);
  const picked = stagePickers[choice](source, { request: transport.request });
  const settings = { ...picked };
  delete settings.phase;
  const driverCallbacks = {};
  const callbackCalls = {};
  for (const name of callbacks) {
    const fn = settings[name];
    delete settings[name];
    callbackCalls[name] = 0;
    driverCallbacks[name] = (...args) => {
      callbackCalls[name] += 1;
      return fn(...args);
    };
  }
  const host = previewReviewHost(choice, settings);
  const drivers = { ...host.drivers, ...driverCallbacks };
  return {
    job: host.job,
    drivers,
    calls: host.calls,
    callbackCalls,
    transport,
    async run() {
      const result = await reviewPreviewShutdownJob(host.job, drivers);
      assertSafeShutdownReviewOutput(choice, result);
      return result;
    },
    async call(jobOverride, driversOverride) {
      const result = await reviewPreviewShutdownJob(jobOverride, driversOverride);
      assertSafeShutdownReviewOutput(choice, result);
      return result;
    },
  };
}

export function assertZeroActivity(host) {
  assert.deepEqual(host.calls, {
    sessions: 0,
    closed: 0,
    pull: 0,
    requests: 0,
  });
  assert.deepEqual(host.transport.calls, []);
  assert.deepEqual(host.transport.writes, []);
  for (const [name, count] of Object.entries(host.callbackCalls)) {
    assert.equal(count, 0, `expected zero ${name} calls`);
  }
}

export function malformedShutdownReviewCases(hosts) {
  let getterCalls = 0;
  const getter = {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "unexpected";
    },
  };
  const omit = (record, key) => {
    const copy = { ...record };
    delete copy[key];
    return copy;
  };
  const { queues, delivery, registry, deployments, release } = hosts;
  const frontendCredentials = deployments.job.credentials;

  const cases = [
    // Non-plain, primitive, Proxy, prototype, Symbol, non-enumerable, getter inputs and drivers.
    ["null input", queues, null, queues.drivers],
    ["undefined input", queues, undefined, queues.drivers],
    ["primitive input", queues, "queues", queues.drivers],
    ["array input", queues, [], queues.drivers],
    ["proxied input", queues, new Proxy(queues.job, {}), queues.drivers],
    [
      "null-prototype input",
      queues,
      Object.assign(Object.create(null), queues.job),
      queues.drivers,
    ],
    [
      "inherited property input",
      queues,
      Object.assign(Object.create({ inherited: true }), queues.job),
      queues.drivers,
    ],
    [
      "symbol key input",
      queues,
      { ...queues.job, [Symbol("extra")]: true },
      queues.drivers,
    ],
    [
      "non-enumerable input field",
      queues,
      Object.defineProperty({ ...queues.job }, "hidden", { value: "x" }),
      queues.drivers,
    ],
    [
      "getter on input",
      queues,
      Object.defineProperty({ ...queues.job }, "journalAccessToken", getter),
      queues.drivers,
    ],
    [
      "getter on nested env",
      queues,
      {
        ...queues.job,
        env: Object.defineProperty({ ...queues.job.env }, "PR_NUMBER", getter),
      },
      queues.drivers,
    ],
    ["null drivers", queues, queues.job, null],
    ["undefined drivers", queues, queues.job, undefined],
    ["proxied drivers", queues, queues.job, new Proxy(queues.drivers, {})],
    [
      "null-prototype drivers",
      queues,
      queues.job,
      Object.assign(Object.create(null), queues.drivers),
    ],
    [
      "getter on drivers",
      queues,
      queues.job,
      Object.defineProperty(
        { ...queues.drivers },
        "verifyPublishersStopped",
        getter,
      ),
    ],

  ];

  const badJob = (host, label, patch) =>
    cases.push([label, host, { ...host.job, ...patch }, host.drivers]);
  const badDrivers = (host, label, patch) =>
    cases.push([label, host, host.job, { ...host.drivers, ...patch }]);
  const callback = async () => true;
  cases.push(["missing review", queues, omit(queues.job, "review"), queues.drivers]);
  for (const review of ["closure", "request", "installed", "__proto__", "toString"]) {
    badJob(queues, "invalid choice " + review, { review });
  }

  for (const [choice, host] of Object.entries(hosts)) {
    badJob(host, "phase field for " + choice, { phase: choice });
    for (const check of stageCallbacks[choice]) {
      badJob(host, check + " supplied in " + choice + " settings", { [check]: callback });
      badJob(host, check + " disguised as data for " + choice, { [check]: "unexpected" });
      cases.push(["missing " + check + " for " + choice, host, host.job, omit(host.drivers, check)]);
    }
    for (const check of stageCallbacks.release) {
      if (!stageCallbacks[choice].includes(check)) {
        badDrivers(host, check + " supplied too early for " + choice, { [check]: callback });
      }
    }
  }

  for (const key of ["request", "connectCoordinator", "readPr", "authorizeQueueRemoval"]) {
    badJob(queues, key + " in job", { [key]: callback });
  }
  badJob(delivery, "retirement authorization", { authorizeRetirement: callback });
  badJob(delivery, "retirement writer", { recordRetirementAccess: {} });
  badJob(release, "approval writer", { approvalWriterToken: "extra" });
  badJob(deployments, "deployment writer", { vercelRemovalAccessToken: "extra" });
  badJob(delivery, "override step", { step: "record-services" });
  badDrivers(queues, "process launcher", { spawnSync: callback });
  badDrivers(delivery, "frontend probe", { sendFrontend: callback });
  badDrivers(queues, "authorization callback", { authorizeQueueRemoval: callback });

  for (const [earlier, required, key] of [
    [null, queues, "journalAccessToken"],
    [queues, delivery, "retirementAccessToken"],
    [registry, deployments, "deploymentJournalAccessToken"],
    [deployments, release, "approvalReleaseAccessToken"],
  ]) {
    cases.push(["missing " + key, required, omit(required.job, key), required.drivers]);
    if (earlier) badJob(earlier, key + " supplied too early", { [key]: "extra" });
  }
  for (const host of [queues, delivery, registry]) {
    badJob(host, "unexpected frontend credentials for " + host.job.review, { credentials: frontendCredentials });
  }
  for (const host of [deployments, release]) {
    badJob(host, "missing frontend credentials for " + host.job.review, { credentials: registry.job.credentials });
  }
  badDrivers(release, "proxied callback", {
    verifyExternalCleanup: new Proxy(release.drivers.verifyExternalCleanup, {}),
  });
  badDrivers(queues, "invalid coordinator client", { Client: () => ({}) });

  badJob(queues, "missing progress", { changeAccessToken: "synthetic-change-only" });
  badJob(delivery, "missing change", { progressAccessToken: "synthetic-progress-only" });
  badJob(queues, "empty binding reader", { bindingJournalToken: "" });
  badJob(queues, "undefined binding reader", { bindingJournalToken: undefined });
  badJob(queues, "mismatched coordinator endpoint", {
    coordinator: { ...queues.job.coordinator, expectedEndpoint: "0".repeat(64) },
  });
  badJob(queues, "shared journal and approval reader", {
    journalAccessToken: queues.job.approvalAccessToken,
  });
  badJob(deployments, "shared journal and frontend reader", {
    deploymentJournalAccessToken: frontendCredentials.VERCEL_CLIENT_SECRET,
  });
  badJob(queues, "untrusted attempt", { env: { ...queues.job.env, GITHUB_RUN_ATTEMPT: "2" } });
  return { cases, getterCalls: () => getterCalls };
}
