import { runPreviewReview } from "../../scripts/preview-review.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { previewDatabaseEndpoint } from "../../../workspace-cloud-run/src/preview-identity.mjs";
import {
  coordinatorDatabase, coordinatorRole, sessionCheckQuery,
} from "../../../../.github/actions/workspace-backend-preview/coordinator-connector.mjs";
import { reviewPreviewJob } from "./review-preview-job.mjs";

const openReviews = new Set(["request", "initial-build", "initial-provision"]);

// Exercise the complete job at the driver boundary. The session check runs
// before the existing ordered transaction fixture for every lease sample.
export function previewReviewHost(review, options) {
  const { connectCoordinator, readPr, request, ...config } = options;
  const endpointUrl = new URL(`postgresql://ep-synthetic-coord-1.c-2.eu-central-1.aws.neon.tech/${coordinatorDatabase}`);
  endpointUrl.username = coordinatorRole;
  endpointUrl.password = "synthetic";
  endpointUrl.searchParams.set("sslmode", "verify-full");
  const connectionString = endpointUrl.href;
  const job = {
    ...config, review,
    coordinator: { connectionString, expectedEndpoint: previewDatabaseEndpoint(connectionString) },
  };
  const calls = { sessions: 0, closed: 0, pull: 0, requests: 0 };
  const endpoint = config.env.PR_NUMBER;
  class Client extends EventEmitter {
    async connect() {
      calls.sessions++;
      this.leases = await connectCoordinator();
    }
    async query(sql, values) {
      if (sql === sessionCheckQuery && !this.verified) {
        this.verified = true;
        return { rows: [{
          current_database: coordinatorDatabase,
          session_role: coordinatorRole,
          effective_role: coordinatorRole,
          primary_server: true,
          default_transaction_read_only: "on",
          transaction_read_only: "on",
        }] };
      }
      assert.equal(this.verified, true);
      return this.leases.query(sql, values);
    }
    async end() {
      calls.closed++;
      await this.leases.end();
    }
  }
  const open = openReviews.has(review);
  const drivers = {
    Client,
    request: (...args) => { calls.requests++; return request(...args); },
  };
  if (open) {
    drivers.spawnSync = (_, args, { env }) => {
      calls.pull++;
      assert.ok(env.GH_TOKEN === options.credentials.GH_TOKEN);
      assert.equal(args.at(-1), "repos/Deskohub/deskohub-site/pulls/" + endpoint);
      return { status: 0, signal: null, stdout: Buffer.from(JSON.stringify(readPr(endpoint))) };
    };
  }
  const settings = {
    ...config.env,
    ...config.credentials,
    WORKSPACE_PREVIEW_WORKFLOW_ID: config.workflowId,
    WORKSPACE_PREVIEW_NEON_PROJECT_ID: config.neonProjectId,
    WORKSPACE_PREVIEW_COORDINATOR_URL: connectionString,
    WORKSPACE_PREVIEW_COORDINATOR_ENDPOINT: job.coordinator.expectedEndpoint,
    WORKSPACE_PREVIEW_APPROVAL_READER: config.approvalAccessToken,
    WORKSPACE_PREVIEW_SANDBOX_READER: config.sandboxAccessToken,
    WORKSPACE_PREVIEW_DRAIN_READER: config.receiptAccessToken,
    ...(open && {
      WORKSPACE_PREVIEW_DEPLOYMENT_READER: config.deploymentRequestToken,
      WORKSPACE_PREVIEW_CHANGE_READER: config.changeAccessToken,
      WORKSPACE_PREVIEW_PROGRESS_READER: config.progressAccessToken,
    }),
    ...(Object.hasOwn(config,"bindingJournalToken") && {
      WORKSPACE_PREVIEW_BINDING_READER: config.bindingJournalToken,
    }),
  };
  return {
    calls, drivers, job, settings,
    command: (overrides = {}) => runPreviewReview([review], { ...settings, ...overrides }, drivers),
    run: () => reviewPreviewJob(job, drivers),
  };
}
