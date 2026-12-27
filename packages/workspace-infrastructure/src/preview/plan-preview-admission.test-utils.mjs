import assert from "node:assert/strict";
import { openShutdownReaderInput } from "./preview-review.test-utils.mjs";

const leakPattern =
  /stub-|synthetic-|vercel\.app|postgres|authorization|bearer|dpl_|br-stub|policy_etag|closed_at|observed_at|wp-[0-9a-f]{6}|[0-9a-f]{40}/i;

export function assertSafeAdmissionOutcome(result) {
  assert.equal(typeof result, "object");
  assert.notEqual(result, null);
  assert.equal(leakPattern.test(JSON.stringify(result)), false);
  const keys = Object.keys(result).sort();
  if (
    result.state === "withdraw-frontend" ||
    result.state === "close-api" ||
    result.state === "review-drain"
  ) {
    assert.deepEqual(keys, ["state"]);
    return;
  }
  if (result.state === "alert") {
    assert.deepEqual(result, {
      state: "alert",
      reason: "database-retired-with-work",
    });
    return;
  }
  if (result.state === "wait") {
    assert.deepEqual(result, {
      state: "wait",
      reason: "build-owned",
    });
    return;
  }
  assert.equal(result.state === "unknown" || result.state === "refused", true);
  assert.deepEqual(keys, ["reason", "state"]);
  assert.equal(typeof result.reason, "string");
  assert.equal(result.reason.length > 0, true);
}

/**
 * Build rejected input variants (off-mode, extraneous callbacks/overrides,
 * unpaired journals, missing/duplicate credentials, proxy, getter) bound to
 * throwing zero-I/O stubs.
 */
export function rejectedAdmissionCases(options, desired) {
  const zeroIo = () => {
    const calls = [];
    let coordinatorCalls = 0;
    const base = openShutdownReaderInput(options, {
      request: async (url) => {
        calls.push(String(url));
        throw new Error("unexpected request");
      },
      connectCoordinator: async () => {
        coordinatorCalls += 1;
        throw new Error("unexpected coordinator");
      },
    });
    return { base, calls, coordinatorCalls: () => coordinatorCalls };
  };

  const makeCase = (label, build) => {
    const io = zeroIo();
    return { label, input: build(io.base), ...io };
  };

  const extraneous = [
    ["readPr", async () => ({})],
    ["authorizeShutdown", async () => true],
    ["verifyPublishersStopped", async () => true],
    ["authorizeDrain", async () => true],
    ["phase", "frontend"],
    ["action", "frontend"],
    ["admission", "open"],
    ["desired", desired],
    ["journalAccessToken", "synthetic-extra-journal-token"],
    ["deploymentRequestToken", "synthetic-extra-request-token"],
    ["sendFrontend", async () => ({})],
    ["database", "present"],
  ];

  return [
    makeCase("mode-off", (base) => ({
      ...base,
      env: { ...base.env, WORKSPACE_PREVIEW_MODE: "off" },
    })),
    ...extraneous.map(([key, value]) =>
      makeCase(`extra:${key}`, (base) => ({ ...base, [key]: value }))
    ),
    makeCase("unpaired-change", (base) => ({
      ...base,
      changeAccessToken: "synthetic-change-only-token",
    })),
    makeCase("unpaired-progress", (base) => ({
      ...base,
      progressAccessToken: "synthetic-progress-only-token",
    })),
    makeCase("missing-vercel-secret", (base) => {
      const credentials = { ...base.credentials };
      delete credentials.VERCEL_CLIENT_SECRET;
      return { ...base, credentials };
    }),
    makeCase("duplicate-receipt-token", (base) => ({
      ...base,
      receiptAccessToken: base.sandboxAccessToken,
    })),
    makeCase("duplicate-binding-token", (base) => ({
      ...base,
      bindingJournalToken: base.approvalAccessToken,
    })),
    makeCase("undefined-binding-token", (base) => ({
      ...base,
      bindingJournalToken: undefined,
    })),
    makeCase("proxy-input", (base) => new Proxy(base, {})),
    makeCase("getter-binding-token", (base) => {
      const copy = { ...base };
      Object.defineProperty(copy, "bindingJournalToken", {
        enumerable: true,
        get() {
          throw new Error("getter invoked");
        },
      });
      return copy;
    }),
  ];
}
