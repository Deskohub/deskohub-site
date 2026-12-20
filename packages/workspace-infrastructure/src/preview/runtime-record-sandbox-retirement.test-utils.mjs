import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { previewSandboxProjectNumber } from "@deskohub/workspace-cloud-run/preview-environment";
import { readPreviewRecordStage } from "../../../../.github/actions/workspace-backend-preview/deployment-stage.mjs";
import { markedDeploymentSecret } from "../../../../.github/actions/workspace-backend-preview/environment-secret.mjs";
import { deleteDrainedDeploymentSecret } from "../../../../.github/actions/workspace-backend-preview/secret-deletion.mjs";
import { createRequestedFoundation } from "./create-requested-foundation.mjs";
import { bindingFixture } from "./install-preview-binding.test-utils.mjs";
import { applyPreviewRecord } from "./preview-record-deploy.ts";
import { admitPreviewRecord, provisionPreviewRecord } from "./provision-preview-record.mjs";
import { runtimeRecordSandbox } from "./runtime-record-sandbox.test-utils.mjs";

/** The record phases of one deployment, in installation order. */
export const recordPhases = (deploymentId) =>
  Object.freeze([
    { deploymentId, phase: "empty" },
    { deploymentId, phase: "services" },
    { deploymentId, phase: "frontend" },
  ]);

/** The run's database secret as the shared sandbox holds it. */
export const databaseOf = (sandbox, run) =>
  structuredClone(
    sandbox.sandbox.secrets.get(
      `projects/${previewSandboxProjectNumber}/secrets/${run.desired.environment_id}-database`
    )
  );

/**
 * One deployment's record extension of a shared synthetic sandbox, created
 * before anything exists in it, with the real stage reader, record stack
 * writer, installer and admission bound to that record's credentials, and
 * the real retirement steps bound to its retirement access.
 */
export const recordDeployment = (sandbox, run, deploymentId) => {
  const record = runtimeRecordSandbox(sandbox, run, deploymentId);
  const { desired } = run;
  const prNumber = Number(desired.resources.pr_number);
  const reader = run.options.sandboxAccessToken;
  const inspect = (deployments, request = record.request) =>
    readPreviewRecordStage({ desired, deployments, accessToken: reader, request });
  // Only the record stack's Alchemy transport writes. No installer.
  const apply = async (before, after) => {
    const stage = await inspect(before);
    assert.ok(stage);
    const creating = after.at(-1)?.phase === "empty";
    const { credentials } = record;
    const proposal = {
      prNumber,
      deployments: after,
      generations: stage.generations,
      accessToken: creating ? credentials.containerAccessToken : credentials.grantAccessToken,
      stateAccessToken: credentials.stateAccessToken,
      request: record.request,
      authorize: async () => true,
    };
    const { policyEtag } = stage.records.at(-1)?.secret ?? {};
    assert.ok(await applyPreviewRecord(creating ? proposal : { ...proposal, policyEtag }));
    return inspect(after);
  };
  const installation = async (prior) => {
    const stage = await inspect(prior);
    assert.ok(stage);
    const sample = await bindingFixture(prNumber, undefined, {
      generation: undefined,
      desired,
      deploymentId,
      reader,
      input: { request: record.request },
    });
    const { owned: _owned, ...write } = sample.write;
    const { credentials } = record;
    const install = {
      installation: {
        ...write,
        request: record.request,
        versionAccessToken: credentials.versionAccessToken,
        bindingJournalToken: credentials.bindingJournalToken,
      },
      deployments: prior,
      stage,
      stateAccessToken: credentials.stateAccessToken,
      containerAccessToken: credentials.containerAccessToken,
      grantAccessToken: credentials.grantAccessToken,
    };
    const admission = (prepared) => {
      const { versionAccessToken: _write, ...read } = install.installation;
      return {
        installation: read,
        stage: prepared.stage,
        deployments: [...prior, { deploymentId, phase: "services" }],
        stateAccessToken: credentials.stateAccessToken,
        grantAccessToken: credentials.grantAccessToken,
      };
    };
    return { sample, install, admission };
  };
  // The real provision and admission of this deployment after `prior`.
  const admitted = async (prior) => {
    const { sample, install, admission } = await installation(prior);
    const prepared = await provisionPreviewRecord(install);
    assert.equal(prepared.state, "record-prepared");
    const result = await admitPreviewRecord(admission(prepared));
    assert.equal(result.state, "record-admitted");
    return { sample, stage: result.stage, deployments: [...prior, recordPhases(deploymentId)[2]] };
  };

  // One real retirement step of this, the oldest, record of `deployments`.
  // Every token comes from `access`, this record's retirement access unless
  // a test substitutes another. Before the deletion, the container step
  // reads the deleting marker with both the delete access and the sandbox
  // reader into `options.markers`.
  const removal = async (deployments, remove, access = record.retirementAccess, options = {}) => {
    const stage = await inspect(deployments);
    assert.ok(stage);
    const [{ secret }, next] = stage.records;
    const common = {
      prNumber,
      deployments,
      generations: stage.generations,
      stateAccessToken: access.stateAccessToken,
      request: options.request ?? record.request,
      remove,
      ...(next && { replacement: {
        accessToken: Redacted.make(reader), deploymentId: next.deploymentId,
        createTime: next.secret.createTime, etag: next.secret.etag, policyEtag: next.secret.policyEtag,
      } }),
    };
    if (remove !== "container")
      return {
        ...common,
        accessToken: access.grantAccessToken,
        policyEtag: options.policyEtag ?? secret.policyEtag,
        authorize: async (owned) => (await owned()) && (await options.authorize?.()) !== false,
      };
    const stored = record.version();
    return {
      ...common,
      accessToken: access.deleteAccessToken,
      secretEtag: options.secretEtag ?? secret.etag,
      deleteContainer: async (owned) => {
        const read = {
          desired,
          accessToken: Redacted.value(access.deleteAccessToken),
          request: common.request,
        };
        const current = await (await markedDeploymentSecret(read, deploymentId))();
        // The sandbox reader sees the same deleting marker.
        const viewed = await (
          await markedDeploymentSecret({ ...read, accessToken: reader }, deploymentId)
        )();
        options.markers?.push(current, viewed);
        return deleteDrainedDeploymentSecret({
          ...read,
          owned,
          deploymentId,
          secret: { generation: current.generation, createTime: secret.createTime, etag: options.secretEtag ?? secret.etag },
          version: { version: "1", createTime: stored.createTime, etag: stored.etag },
          policyEtag: secret.policyEtag,
          authorize: owned,
        });
      },
    };
  };
  return { record, run, inspect, apply, installation, admitted, removal, prNumber, deploymentId };
};

/** A PR's first foundation, created through the deployment's own transport. */
export const recordFoundation = async (sandbox, suite, pr, deploymentId) => {
  const run = sandbox.forPr(suite, pr);
  // Callable before the foundation: the extension creates nothing itself.
  const deployment = recordDeployment(sandbox, run, deploymentId);
  assert.equal(deployment.record.secret(), undefined);
  assert.throws(() => deployment.record.runtime.frontend());
  const created = await createRequestedFoundation({ ...run.options, request: deployment.record.request });
  assert.equal(created.state, "foundation-created");
  return deployment;
};
