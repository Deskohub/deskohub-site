import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import {
  previewFrontendPrincipal,
  previewRuntimeBindingVariable,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  previewDatabaseEndpoint,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { verifyPreviewProbeResponse } from "@deskohub/workspace-cloud-run/preview-probe-response";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { CampaignUnsubscribeToken } from "@deskohub/workspace-rpc";
import { Effect, Redacted, Schema, type Scope } from "effect";
import { frontendEnv } from "./preview-cache-receiver.test-utils";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import {
  bootWorld,
  type InstalledRecordInstallation,
  installedRecordsFor,
} from "./preview-frontend-bootstrap.test-utils";
import {
  previewCaller,
  servePreviewApi,
} from "./preview-frontend-startup.test-utils";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

const { firstCoverage, firstPreviewPair, publishPreviewPair } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/first-preview-publication.test-utils.mjs",
    import.meta.url
  ).href
);
const { revisionEnvironment } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/preview-frontend.test-utils.ts",
    import.meta.url
  ).href
);
const { connectionsFor } = await import(
  new URL(
    "../../../../packages/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs",
    import.meta.url
  ).href
);

const timeout = 120_000;

interface RuntimeRecordFixture extends InstalledRecordInstallation {
  readonly identity: {
    readonly name: string;
    readonly version: string;
    readonly principal: string;
  };
  readonly runtime: {
    readonly api: (versionName: string) => Uint8Array | undefined;
    readonly frontend: () => Uint8Array;
  };
  readonly secret: () => unknown;
  readonly version: () => unknown;
  readonly rejected: readonly unknown[];
}

interface ApprovalRow {
  readonly pr_number: string;
  readonly head_sha: string;
  readonly head_ref: string;
  readonly vercel_deployment_id: string;
  readonly neon_branch_id: string;
}

interface DesiredResources {
  readonly resources: {
    readonly project: string;
    readonly region: string;
    readonly services: { readonly api: string };
  };
}

interface InstalledSandbox {
  readonly running: Map<string, { readonly revision: unknown }>;
  readonly recordVersions: Map<string, Uint8Array>;
  readonly sandbox: {
    readonly secrets: Map<
      string,
      {
        accessPolicy: {
          bindings: { role: string; members: string[] }[];
        };
      }
    >;
  };
}

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

const disposables: (() => Promise<void>)[] = [];

const untrusted = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async () => {
      throw new Error("ambient fetch");
    },
    { preconnect: () => {} }
  )
);

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
  expect(untrusted).not.toHaveBeenCalled();
});

afterAll(() => {
  untrusted.mockRestore();
});

const approvalFor = (
  approvals: readonly ApprovalRow[],
  prNumber: number
): ApprovalRow => {
  const row = approvals.find((entry) => entry.pr_number === String(prNumber));
  if (!row) throw new Error(`Missing approval row for PR ${prNumber}`);
  return row;
};

/** Build local Vercel + Neon startup settings from the approved fixture, never from runtime.record. */
const localDeploymentOf = (
  approval: ApprovalRow,
  deployments: Map<string, { readonly url: string }>
) => {
  const prNumber = Number(approval.pr_number);
  const databaseUrl: Redacted.Redacted<string> =
    connectionsFor(prNumber).pooled;
  const databaseEndpoint = previewDatabaseEndpoint(Redacted.value(databaseUrl));
  if (!databaseEndpoint) throw new Error("Invalid synthetic database endpoint");
  const deployment = deployments.get(approval.vercel_deployment_id);
  if (!deployment)
    throw new Error(
      `Missing Vercel deployment ${approval.vercel_deployment_id}`
    );
  const expected: PreviewProofTarget = {
    prNumber,
    headRef: approval.head_ref,
    commitSha: approval.head_sha,
    deploymentId: approval.vercel_deployment_id,
    neonBranchId: approval.neon_branch_id,
    databaseEndpoint,
  };
  const settings = {
    env: {
      ...frontendEnv(expected),
      VERCEL_URL: deployment.url,
    },
    databaseUrl,
  };
  return { expected, settings };
};

/** Serve the PR's actual deployed Cloud Run API revision from the sandbox via its gated API reader. */
const serveInstalledApi = (
  sandbox: InstalledSandbox,
  desired: DesiredResources,
  installation: RuntimeRecordFixture,
  databaseUrl: Redacted.Redacted<string>
) => {
  const { project, region, services } = desired.resources;
  const key = `projects/${project}/locations/${region}/services/${services.api}`;
  const live = sandbox.running.get(key);
  if (!live) throw new Error(`Missing deployed API revision for ${key}`);
  const runtimeEnv = revisionEnvironment(
    live.revision,
    installation.runtime.api
  );
  const apiBinding = decodePreviewEnvironmentBinding(
    new TextEncoder().encode(runtimeEnv[previewRuntimeBindingVariable])
  );
  if (!apiBinding) throw new Error("Missing installed API runtime binding");
  const host = servePreviewApi(apiBinding.expected, {
    env: runtimeEnv,
    databaseUrl,
  });
  disposables.push(host.dispose);
  return { handler: host.api.handler, unsubscribed: host.unsubscribed };
};

/** Wrap a frozen runtimeRecordSandbox to count gated frontend reads and forbid ungated runtime.record. */
const observeInstallation = (installation: RuntimeRecordFixture) => {
  let frontendReads = 0;
  let recordReads = 0;
  const wrapped: InstalledRecordInstallation & {
    readonly runtime: {
      readonly frontend: () => Uint8Array;
      readonly record: Uint8Array;
    };
  } = {
    identity: installation.identity,
    runtime: {
      frontend: () => {
        frontendReads += 1;
        return installation.runtime.frontend();
      },
      get record(): Uint8Array {
        recordReads += 1;
        throw new Error("ungated runtime.record must never be accessed");
      },
    },
  };
  return {
    wrapped,
    frontendReads: () => frontendReads,
    recordReads: () => recordReads,
  };
};

const connectInstalledHost = (
  deployment: ReturnType<typeof localDeploymentOf>,
  records: ReturnType<typeof installedRecordsFor>,
  options: {
    readonly subject?: string;
    readonly api?: (request: Request) => Promise<Response>;
  } = {}
) => {
  const world = bootWorld(
    deployment.expected,
    records,
    options.subject ?? deployment.expected.deploymentId,
    deployment.settings
  );
  if (options.api) {
    world.provider.answer = options.api;
  }
  disposables.push(world.dispose);
  return world;
};

const expectBootstrapRefused = async (
  world: ReturnType<typeof connectInstalledHost>,
  open = previewFrontendBootstrap(world.input, world.dependencies)
) => {
  const envelopesBefore = world.envelopes.length;
  const issuedBefore = world.issued();
  const refusal = await run(Effect.flip(open));
  expect(refusal).toBeInstanceOf(PreviewBackendUnavailable);
  expect(refusal.reason).toBe("authorization");
  expect(world.envelopes).toHaveLength(envelopesBefore);
  expect(world.issued()).toBe(issuedBefore);
};

const bootAndVerifyGeneration = async (
  world: ReturnType<typeof connectInstalledHost>,
  expected: PreviewProofTarget,
  expectedGeneration: string,
  options: {
    readonly open?: ReturnType<typeof previewFrontendBootstrap>;
    readonly rpcToken?: string;
  } = {}
) => {
  const open =
    options.open ?? previewFrontendBootstrap(world.input, world.dependencies);
  const closed = await run(
    Effect.gen(function* () {
      const session = yield* open;
      const answer = yield* Effect.promise(() => session.probe(world.probe()));
      expect(answer.status).toBe(200);
      expect(answer.headers.get(previewGenerationHeader)).toBe(
        expectedGeneration
      );
      const body = yield* Effect.promise(() => answer.json());
      const proof = verifyPreviewProbeResponse(expected, {
        status: answer.status,
        headers: answer.headers,
        body,
      });
      expect(proof).toBeDefined();
      expect(proof?.generation).toBe(expectedGeneration);
      expect(proof?.commitSha).toBe(expected.commitSha);
      const { rpcToken } = options;
      if (rpcToken) {
        const outcome = yield* session.withClient(previewCaller, (client) =>
          client.unsubscribeOneClick({
            token: CampaignUnsubscribeToken.make(rpcToken),
          })
        );
        expect(outcome).toBe("withdrawn");
      }
      return session;
    })
  );
  expect((await closed.probe(world.probe())).status).toBe(503);
};

test("a simulated secret read checks the deployment identity and its current grant before serving bytes", async () => {
  const version = previewDeploymentRecordName(1, "dpl_Lazy1878");
  if (!version) throw new Error("Missing synthetic version name");
  const principal = previewFrontendPrincipal("dpl_Lazy1878");
  let frontendCalls = 0;
  let recordCalls = 0;
  const entry = {
    identity: { version, principal },
    runtime: {
      frontend: () => {
        frontendCalls += 1;
        throw new Error("Missing controller handoff");
      },
      get record(): Uint8Array {
        recordCalls += 1;
        throw new Error("ungated runtime.record must never be accessed");
      },
    },
  };

  const records = installedRecordsFor(entry);
  expect([...records.versions.keys()]).toEqual([version]);
  expect(records.versions.get(version)).toEqual({ principal });
  expect(frontendCalls).toBe(0);
  expect(recordCalls).toBe(0);

  const unknownVersion = previewDeploymentRecordName(2, "dpl_Other1879");
  if (!unknownVersion) throw new Error("Missing unknown version name");
  const missingReply = await records.requestRecord(
    `https://secretmanager.googleapis.com/v1/${unknownVersion}:access`,
    { method: "GET", redirect: "error" }
  );
  expect(missingReply.status).toBe(404);
  expect(frontendCalls).toBe(0);

  const decodeExchangeToken = Schema.decodeUnknownSync(
    Schema.Struct({ access_token: Schema.String })
  );
  const foreignTokenResponse = await Effect.runPromise(
    records.exchange("dpl_Foreign1879")
  );
  const { access_token: foreignToken } = decodeExchangeToken(
    await foreignTokenResponse.json()
  );
  const forbiddenReply = await records.requestRecord(
    `https://secretmanager.googleapis.com/v1/${version}:access`,
    {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${foreignToken}` },
    }
  );
  expect(forbiddenReply.status).toBe(403);
  expect(frontendCalls).toBe(0);

  const ownTokenResponse = await Effect.runPromise(
    records.exchange("dpl_Lazy1878")
  );
  const { access_token: ownToken } = decodeExchangeToken(
    await ownTokenResponse.json()
  );
  const deniedReply = await records.requestRecord(
    `https://secretmanager.googleapis.com/v1/${version}:access`,
    {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${ownToken}` },
    }
  );
  expect(deniedReply.status).toBe(403);
  expect(frontendCalls).toBe(1);
  expect(recordCalls).toBe(0);

  expect(() => installedRecordsFor(entry, entry)).toThrow();
  expect(() =>
    installedRecordsFor({
      identity: { version: "not-a-version", principal },
      runtime: { frontend: () => new Uint8Array() },
    })
  ).toThrow();
  expect(() =>
    installedRecordsFor({
      identity: { version, principal: "not-a-principal" },
      runtime: { frontend: () => new Uint8Array() },
    })
  ).toThrow();
});

test(
  "each installed frontend serves its own approved deployment and remains independent when its sibling stops serving",
  async () => {
    const pair = await publishPreviewPair(
      firstPreviewPair({ installed: true })
    );
    const {
      original,
      sibling,
      published: [firstPublished, secondPublished],
    } = pair;
    const sandbox: InstalledSandbox = original.sandbox;
    expect(original.installed).toBe(true);
    expect(sibling.installed).toBe(true);
    expect(original.sandbox).toBe(sibling.sandbox);
    expect(sandbox.recordVersions.size).toBe(0);

    const recordA: RuntimeRecordFixture =
      original.publication.provisioned.record;
    const recordSibling: RuntimeRecordFixture =
      sibling.publication.provisioned.record;

    const observedA = firstPublished.observed;
    const observedSibling = secondPublished.observed;
    expect(observedA.generation).not.toBe(observedSibling.generation);

    const [coverageA, coverageSibling] = await Promise.all([
      firstCoverage(original),
      firstCoverage(sibling),
    ]);
    expect(coverageA.target.generation).toBe(observedA.generation);
    expect(coverageSibling.target.generation).toBe(observedSibling.generation);

    const initialApprovals: readonly ApprovalRow[] =
      original.approvals().approvals;
    const deploymentA = localDeploymentOf(
      approvalFor(initialApprovals, 1),
      original.world.deployments
    );
    const deploymentSibling = localDeploymentOf(
      approvalFor(initialApprovals, 2),
      sibling.world.deployments
    );
    expect(deploymentA.expected.commitSha).toBe(
      deploymentSibling.expected.commitSha
    );
    expect(deploymentA.expected.deploymentId).toBe(original.deploymentId);
    expect(deploymentSibling.expected.deploymentId).toBe(sibling.deploymentId);

    // Register both installed runtimeRecordSandboxes through observed wrappers.
    // neither runtime.frontend() nor ungated runtime.record is read at registration.
    const spyA = observeInstallation(recordA);
    const spySibling = observeInstallation(recordSibling);
    const records = installedRecordsFor(spyA.wrapped, spySibling.wrapped);
    expect([...records.versions.keys()]).toEqual([
      recordA.identity.version,
      recordSibling.identity.version,
    ]);
    expect(spyA.frontendReads()).toBe(0);
    expect(spySibling.frontendReads()).toBe(0);
    expect(spyA.recordReads()).toBe(0);
    expect(spySibling.recordReads()).toBe(0);

    // Real deployed API revisions from the same sandbox, read through each record's gated API reader.
    const apiA = serveInstalledApi(
      sandbox,
      original.desired,
      recordA,
      deploymentA.settings.databaseUrl
    );
    const apiSibling = serveInstalledApi(
      sandbox,
      sibling.desired,
      recordSibling,
      deploymentSibling.settings.databaseUrl
    );

    const worldA = connectInstalledHost(deploymentA, records, {
      api: apiA.handler,
    });
    const worldSibling = connectInstalledHost(deploymentSibling, records, {
      api: apiSibling.handler,
    });
    const openA = previewFrontendBootstrap(worldA.input, worldA.dependencies);
    const openSibling = previewFrontendBootstrap(
      worldSibling.input,
      worldSibling.dependencies
    );

    await bootAndVerifyGeneration(
      worldA,
      deploymentA.expected,
      observedA.generation,
      { open: openA, rpcToken: "pr1-initial-a" }
    );
    expect(worldA.stages).toEqual([
      "subject",
      "exchange",
      "subject",
      "exchange",
      "identity",
      "probe",
      "probe",
      "rpc",
    ]);
    await bootAndVerifyGeneration(
      worldSibling,
      deploymentSibling.expected,
      observedSibling.generation,
      { open: openSibling, rpcToken: "pr2-initial" }
    );
    expect(worldSibling.stages).toEqual([
      "subject",
      "exchange",
      "subject",
      "exchange",
      "identity",
      "probe",
      "probe",
      "rpc",
    ]);
    expect(apiA.unsubscribed).toEqual(["pr1-initial-a"]);
    expect(apiSibling.unsubscribed).toEqual(["pr2-initial"]);
    expect(spyA.frontendReads()).toBe(1);
    expect(spySibling.frontendReads()).toBe(1);
    expect(records.reads).toEqual([
      recordA.identity.version,
      recordSibling.identity.version,
    ]);

    const readsABeforeCross = spyA.frontendReads();
    const readsSiblingBeforeCross = spySibling.frontendReads();
    const siblingReadingA = connectInstalledHost(deploymentA, records, {
      subject: deploymentSibling.expected.deploymentId,
      api: apiA.handler,
    });
    await expectBootstrapRefused(siblingReadingA);
    expect(siblingReadingA.stages).toEqual(["subject", "exchange"]);
    expect(records.reads.at(-1)).toBe(recordA.identity.version);

    const aReadingSibling = connectInstalledHost(deploymentSibling, records, {
      subject: deploymentA.expected.deploymentId,
      api: apiSibling.handler,
    });
    await expectBootstrapRefused(aReadingSibling);
    expect(aReadingSibling.stages).toEqual(["subject", "exchange"]);
    expect(records.reads.at(-1)).toBe(recordSibling.identity.version);

    expect(spyA.frontendReads()).toBe(readsABeforeCross);
    expect(spySibling.frontendReads()).toBe(readsSiblingBeforeCross);

    const liveSecretA = sandbox.sandbox.secrets.get(recordA.identity.name);
    if (!liveSecretA) throw new Error("Missing live sandbox secret for PR 1");
    const originalBindingsA = structuredClone(
      liveSecretA.accessPolicy.bindings
    );
    liveSecretA.accessPolicy.bindings = originalBindingsA.map((binding) => ({
      ...binding,
      members: binding.members.filter(
        (member) => member !== recordA.identity.principal
      ),
    }));

    expect(recordA.runtime.api(recordA.identity.version)).toBeDefined();
    await expectBootstrapRefused(worldA, openA);
    expect(spyA.frontendReads()).toBe(readsABeforeCross + 1);
    await bootAndVerifyGeneration(
      worldSibling,
      deploymentSibling.expected,
      observedSibling.generation,
      { open: openSibling }
    );
    expect(spySibling.frontendReads()).toBe(readsSiblingBeforeCross + 1);

    liveSecretA.accessPolicy.bindings = originalBindingsA;
    await bootAndVerifyGeneration(
      worldA,
      deploymentA.expected,
      observedA.generation,
      { open: openA, rpcToken: "pr1-restored-a" }
    );
    expect(apiA.unsubscribed).toEqual(["pr1-initial-a", "pr1-restored-a"]);
    expect(spyA.frontendReads()).toBe(readsABeforeCross + 2);

    expect(spyA.recordReads()).toBe(0);
    expect(spySibling.recordReads()).toBe(0);
    expect(recordA.rejected).toBeEmpty();
    expect(recordSibling.rejected).toBeEmpty();
  },
  timeout
);
