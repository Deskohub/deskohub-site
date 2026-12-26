import { runPreviewReview } from "../../scripts/preview-review.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { previewDatabaseEndpoint } from "../../../workspace-cloud-run/src/preview-identity.mjs";
import {
  coordinatorDatabase, coordinatorRole, sessionCheckQuery,
} from "../../../../.github/actions/workspace-backend-preview/coordinator-connector.mjs";
import { isOpenPreviewReview, reviewPreviewJob } from "./review-preview-job.mjs";

// Use the pinned session and PR readers for both request and E2E jobs.
export function previewReaderDrivers(options, endpoint, sessionRow) {
  const { connectCoordinator, readPr, request } = options;
  const endpointUrl = new URL(`postgresql://ep-synthetic-coord-1.c-2.eu-central-1.aws.neon.tech/${coordinatorDatabase}`);
  endpointUrl.username = coordinatorRole;
  endpointUrl.password = "synthetic";
  endpointUrl.searchParams.set("sslmode", "verify-full");
  const connectionString = endpointUrl.href;
  const coordinator = { connectionString, expectedEndpoint: previewDatabaseEndpoint(connectionString) };
  const calls = { sessions: 0, closed: 0, pull: 0, requests: 0 };
  const githubToken = options.credentials.GH_TOKEN;
  class Client extends EventEmitter {
    async connect() {
      calls.sessions++;
      this.leases = await connectCoordinator();
    }
    async query(sql, values) {
      if (sql === sessionCheckQuery && !this.verified) {
        this.verified = true;
        return { rows: [sessionRow ? sessionRow() : {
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
      if (this.leases) await this.leases.end();
    }
  }
  const drivers = {
    Client,
    request: (...args) => { calls.requests++; return request(...args); },
  };
  if (endpoint !== undefined) {
    drivers.spawnSync = (file, args, { env }) => {
      assert.equal(file, "/usr/bin/gh");
      calls.pull++;
      assert.ok(env.GH_TOKEN === githubToken);
      assert.equal(args.at(-1), "repos/Deskohub/deskohub-site/pulls/" + endpoint);
      return { status: 0, signal: null, stdout: Buffer.from(JSON.stringify(readPr(endpoint))) };
    };
  }
  return { calls, coordinator, drivers };
}

export function previewReviewHost(review, options) {
  const open = isOpenPreviewReview(review);
  const { connectCoordinator: _connection, readPr: _read, request: _request, ...config } = options;
  const { calls, drivers, coordinator } = previewReaderDrivers(options, open ? config.env.PR_NUMBER : undefined);
  const job = { ...config, review, coordinator };
  const settings = {
    ...config.env,
    ...config.credentials,
    WORKSPACE_PREVIEW_WORKFLOW_ID: config.workflowId,
    WORKSPACE_PREVIEW_NEON_PROJECT_ID: config.neonProjectId,
    WORKSPACE_PREVIEW_COORDINATOR_URL: coordinator.connectionString,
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
