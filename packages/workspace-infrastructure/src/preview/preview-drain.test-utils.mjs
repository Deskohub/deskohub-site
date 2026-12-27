import { jest } from "bun:test";
import assert from "node:assert/strict";
import { extendFixture, recordedRequests } from "./request-history.test-utils.mjs";
import {
  previewEnvironmentState, previewQueueTopics,
} from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { initialServiceSandbox } from "./initial-service-deploy.test-utils.mjs";
import { closingOptions, publishForDrain, stopForDrain } from "./preview-shutdown.test-utils.mjs";
import { retirePreviewQueue } from "./retire-preview-queue.mjs";
import { approvalStorage } from "../../../../.github/actions/workspace-backend-preview/approval-storage.test-utils.mjs";
import { setup } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";

// GitHub records the closure to seconds. The provider cannot remove a
// queue until that instant has passed and its drain still predates it.
// Tests hold the clock (test-clock.preload.ts), so move it there.
export const passPreviewClosure = pr => jest.advanceTimersByTime(Math.max(0, Date.parse(pr.closed_at) + 1 - Date.now()));

const bucket = previewEnvironmentState.bucket;
export const drainStorageFixture = (run, pr, desired, dispatch, { recordCalls = true } = {}) => {
  const number=Number(desired.resources.pr_number);
  const key = "preview-drains/v1/" + desired.environment_id + ".json";
  const receiptAccessToken = "synthetic-drain-writer-" + number;
  const hooks = {};
  const record = approvalStorage({ bucket, key, hooks });
  const confirmationKey = "preview-drain-confirmations/v1/" + desired.environment_id + ".json";
  const confirmationHooks = {};
  const confirmation = approvalStorage({ bucket, key: confirmationKey, hooks: confirmationHooks });
  const calls = recordCalls ? [] : undefined;
  const capture = { retired: false, stopped: true, approvals: [], uploads: 0, confirmations: 0 };
  // By default a merge also removes the integration's database branch at
  // once. Pass `retired: false` to model that removal separately.
  const close = (merged = true, retired = merged) => {
    const closed = new Date(Date.now() + 2_000).toISOString().replace(/\.\d+Z$/, "Z");
    Object.assign(pr, { state: "closed", closed_at: closed, merged, merged_at: merged ? closed : null });
    capture.retired = retired;
  };
  const request = async (input, init) => {
    const url = new URL(input);
    calls?.push({url, method: init.method});
    if (init.headers?.Authorization === "Bearer " + receiptAccessToken) {
      assert.equal(url.host, "storage.googleapis.com");
      const root = "/storage/v1/b/" + bucket;
      if (url.pathname === root && init.method === "GET") return Response.json({ name: bucket, projectNumber: "759037106024" });
      const path = url.searchParams.get("prefix") ?? url.searchParams.get("name");
      const confirming = path === confirmationKey || url.pathname === root + "/o/" + encodeURIComponent(confirmationKey);
      const object = confirming ? confirmation : record;
      const expected = confirming ? confirmationKey : key;
      if (url.pathname === root + "/o" && init.method === "GET") {
        assert.equal(url.searchParams.get("prefix"), expected);
        return object.listing(url);
      }
      if (url.pathname === "/upload" + root + "/o" && init.method === "POST") {
        if (confirming) {
          capture.confirmed = new Date().toISOString();
          capture.confirmations++;
        } else {
          capture.creation = new Date().toISOString();
          capture.uploads++;
        }
        assert.equal(url.searchParams.get("ifGenerationMatch"), "0");
        return object.upload(url, init);
      }
      assert.equal(init.method, "GET");
      assert.equal(url.pathname, root + "/o/" + encodeURIComponent(expected));
      const result = object.object(url);
      if (result.ok && !url.searchParams.has("alt")) {
        assert.equal(url.searchParams.get("fields"), "bucket,name,generation,timeCreated");
        return Response.json({ ...await result.json(), timeCreated: confirming ? capture.confirmed : capture.creation });
      }
      return result;
    }
    if (capture.retired && url.host === "console.neon.tech") {
      if (url.pathname.endsWith("/branches")) return Response.json({ branches: [], pagination: {} });
      return Response.json({code:"BRANCH_NOT_FOUND",message:"branch not found"},{status:404});
    }
    return dispatch.request(input, init);
  };
  const options = { ...dispatch, request, receiptAccessToken,
    authorizeDrain: async (target) => {
      capture.approvals.push(target);
      return true;
    },
    verifyPublishersStopped: async () => capture.stopped,
  };
  return {
    run, pr, desired, options, key, record, hooks, capture, close, confirmation, confirmationKey, confirmationHooks,
    get calls() { return recordedRequests(calls); },
  };
};

export const drainFixture = ({ recordCalls = true } = {}) => {
  const mock = initialServiceSandbox({ recordCalls });
  const suite = setup();
  const forPr = (number) => {
    const run = mock.forPr(suite, number);
    const pr = suite.world.prs.get(number);
    const desired = run.desired;
    const dispatch = closingOptions(run);
    const fixture=drainStorageFixture(run,pr,desired,dispatch,{ recordCalls });
    const {options}=fixture;
    const drain = async (count = previewQueueTopics.length) => {
      await publishForDrain(run);
      await stopForDrain(run);
      for (const topic of previewQueueTopics.slice(0, count)) {
        assert.deepEqual(await retirePreviewQueue(options), { state: "enqueue-revoked", topic });
      }
    };
    return extendFixture(fixture, { drain });
  };
  return { mock, suite, forPr };
};
