// Test-only helpers for `planPreviewDrain`. Picks only the strict open-drain
// reader fields and never forwards authorizers, writers, or extra tokens.
import assert from "node:assert/strict";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { openShutdownReaderInput } from "./preview-review.test-utils.mjs";

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-pr-|br-stub|policy_etag|closed_at|observed_at|evidence_digest|approval_digest|secret-in-error|wp-[0-9a-f]{6}-|sha256:/i;

export function openDrainReaderInput(source, overrides = {}) {
  return openShutdownReaderInput(source, {
    verifyPublishersStopped: source.verifyPublishersStopped,
    ...overrides,
  });
}

/**
 * Assert the advisory output has exact minimal keys and leaks no authorities,
 * ids, digests, URLs, or timestamps.
 */
export function assertSafeOpenDrainOutput(result) {
  assert.equal(typeof result, "object");
  assert.notEqual(result, null);
  assert.equal(leakPattern.test(JSON.stringify(result)), false);
  const keys = Object.keys(result).sort();
  if (result.state === "retire-queue-grant") {
    assert.deepEqual(keys, ["state", "topic"]);
    assert.ok(previewQueueTopics.includes(result.topic));
    return;
  }
  if (result.state === "record-drain" || result.state === "drain-recorded") {
    assert.deepEqual(keys, ["state"]);
    return;
  }
  if (result.state === "wait") {
    assert.deepEqual(keys, ["reason", "state"]);
    assert.ok(
      result.reason === "build-owned" || result.reason === "queue-draining"
    );
    return;
  }
  if (result.state === "alert") {
    assert.deepEqual(keys, ["reason", "state"]);
    assert.equal(result.reason, "database-retired-with-work");
    return;
  }
  assert.equal(result.state, "refused");
  assert.deepEqual(keys, ["reason", "state"]);
  assert.equal(typeof result.reason, "string");
  assert.ok(result.reason.length > 0);
}

/**
 * Build a fresh human-reviewed dispatch over the same underlying preview state
 * with a new active GitHub run ID, workflow SHA, and coordinator lease row.
 */
export function freshDispatchInput(
  source,
  { runId = "9501", workflowSha = "e".repeat(40), requestOverride } = {}
) {
  const originalRunId = source.env.GITHUB_RUN_ID;
  const baseRequest = requestOverride ?? source.request;
  const request = async (input, init) => {
    const url = new URL(input);
    const runSegment = `/actions/runs/${runId}`;
    if (url.host === "api.github.com" && url.pathname.includes(runSegment)) {
      const mapped = new URL(url.href);
      mapped.pathname = mapped.pathname.replace(
        runSegment,
        `/actions/runs/${originalRunId}`
      );
      const response = await baseRequest(mapped.href, init);
      if (url.pathname.endsWith("/approvals") || !response.ok) return response;
      const body = await response.json();
      return Response.json({
        ...body,
        id: Number(runId),
        run_attempt: 1,
        head_sha: workflowSha,
        status: "in_progress",
        conclusion: null,
      });
    }
    return baseRequest(input, init);
  };
  const connectCoordinator = async () => {
    const client = await source.connectCoordinator();
    const query = client.query.bind(client);
    return {
      ...client,
      on: client.on.bind(client),
      end: client.end.bind(client),
      query: async (sql, values) => {
        const result = await query(sql, values);
        if (Array.isArray(values) && Array.isArray(result?.rows)) {
          return {
            ...result,
            rows: result.rows.map((row) => ({
              ...row,
              run_id: runId,
              run_attempt: "1",
            })),
          };
        }
        return result;
      },
    };
  };
  return openDrainReaderInput(source, {
    env: {
      ...structuredClone(source.env),
      GITHUB_RUN_ID: runId,
      GITHUB_WORKFLOW_SHA: workflowSha,
      GITHUB_SHA: workflowSha,
    },
    request,
    connectCoordinator,
  });
}

/**
 * Construct malformed, proxy, getter, extra, missing, unpaired, and colliding
 * inputs for pre-I/O rejection testing. Every case must refuse with zero I/O.
 */
export function invalidOpenDrainInputs(valid, onGetterInvoked) {
  const withGetter = (target, key) => {
    const copy = { ...target };
    Object.defineProperty(copy, key, {
      enumerable: true,
      get() {
        onGetterInvoked(key);
        return target[key];
      },
    });
    return copy;
  };
  const withHidden = (target) => {
    const copy = { ...target };
    Object.defineProperty(copy, "hidden", {
      enumerable: false,
      value: "nope",
    });
    return copy;
  };
  const withSymbol = (target) => ({ ...target, [Symbol("extra")]: true });
  const withoutKey = (target, key) => {
    const copy = { ...target };
    delete copy[key];
    return copy;
  };
  const nullProto = Object.assign(Object.create(null), valid);

  return [
    ["null", null],
    ["undefined", undefined],
    ["array", [valid]],
    ["null-prototype input", nullProto],
    ["proxy input", new Proxy(valid, {})],
    ["proxy env", { ...valid, env: new Proxy(valid.env, {}) }],
    [
      "proxy credentials",
      { ...valid, credentials: new Proxy(valid.credentials, {}) },
    ],
    ["proxy request", { ...valid, request: new Proxy(valid.request, {}) }],
    [
      "proxy connectCoordinator",
      {
        ...valid,
        connectCoordinator: new Proxy(valid.connectCoordinator, {}),
      },
    ],
    [
      "proxy verifyPublishersStopped",
      {
        ...valid,
        verifyPublishersStopped: new Proxy(valid.verifyPublishersStopped, {}),
      },
    ],
    ["getter on input", withGetter(valid, "receiptAccessToken")],
    ["getter on env", { ...valid, env: withGetter(valid.env, "PR_NUMBER") }],
    [
      "getter on credentials",
      {
        ...valid,
        credentials: withGetter(valid.credentials, "GH_TOKEN"),
      },
    ],
    ["non-enumerable on input", withHidden(valid)],
    ["symbol key on input", withSymbol(valid)],
    ["extra authorizeDrain", { ...valid, authorizeDrain: async () => true }],
    [
      "extra authorizeShutdown",
      { ...valid, authorizeShutdown: async () => true },
    ],
    [
      "extra authorizeQueueRemoval",
      { ...valid, authorizeQueueRemoval: async () => true },
    ],
    ["extra readPr", { ...valid, readPr: async () => ({}) }],
    [
      "extra journalAccessToken",
      { ...valid, journalAccessToken: "synthetic-extra-journal" },
    ],
    [
      "extra retirementAccessToken",
      { ...valid, retirementAccessToken: "synthetic-extra-retirement" },
    ],
    ["extra updated flag", { ...valid, updated: true }],
    ["missing verifyPublishersStopped", withoutKey(valid, "verifyPublishersStopped")],
    ["missing receiptAccessToken", withoutKey(valid, "receiptAccessToken")],
    [
      "missing VERCEL_CLIENT_SECRET",
      {
        ...valid,
        credentials: withoutKey(valid.credentials, "VERCEL_CLIENT_SECRET"),
      },
    ],
    [
      "extra credential key",
      {
        ...valid,
        credentials: { ...valid.credentials, VERCEL_TOKEN: "synthetic-extra" },
      },
    ],
    [
      "unpaired changeAccessToken",
      { ...valid, changeAccessToken: "synthetic-change-only" },
    ],
    [
      "unpaired progressAccessToken",
      { ...valid, progressAccessToken: "synthetic-progress-only" },
    ],
    [
      "undefined bindingJournalToken",
      { ...valid, bindingJournalToken: undefined },
    ],
    ["blank bindingJournalToken", { ...valid, bindingJournalToken: "" }],
    [
      "colliding receipt and sandbox token",
      { ...valid, receiptAccessToken: valid.sandboxAccessToken },
    ],
    [
      "colliding receipt and Vercel secret",
      { ...valid, receiptAccessToken: valid.credentials.VERCEL_CLIENT_SECRET },
    ],
    [
      "colliding update tokens",
      {
        ...valid,
        changeAccessToken: "synthetic-same-update",
        progressAccessToken: "synthetic-same-update",
      },
    ],
    [
      "colliding binding and approval token",
      { ...valid, bindingJournalToken: valid.approvalAccessToken },
    ],
    [
      "unprotected ref",
      { ...valid, env: { ...valid.env, GITHUB_REF_PROTECTED: "false" } },
    ],
    [
      "wrong event",
      { ...valid, env: { ...valid.env, GITHUB_EVENT_NAME: "pull_request" } },
    ],
    [
      "second run attempt",
      { ...valid, env: { ...valid.env, GITHUB_RUN_ATTEMPT: "2" } },
    ],
    [
      "mismatched workflow sha",
      { ...valid, env: { ...valid.env, GITHUB_SHA: "0".repeat(40) } },
    ],
    [
      "extra env field",
      { ...valid, env: { ...valid.env, EXTRA_FLAG: "1" } },
    ],
  ];
}
