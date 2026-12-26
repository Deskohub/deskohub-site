import { previewProbeRoute } from "@deskohub/workspace-cloud-run/preview-api-routes";
import { previewApplicationSettingsVariable } from "@deskohub/workspace-cloud-run/preview-application-settings";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import {
  previewRuntimeBindingVariable,
  previewSandboxProjectNumber,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  decodePreviewEnvironmentBinding,
  encodePreviewEnvironmentBinding,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { previewFrontendRoute } from "@deskohub/workspace-cloud-run/preview-frontend-route";
import { previewProbePath } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { HttpRouter } from "effect/http";
import * as Redacted from "effect/Redacted";

import { previewAction } from "./preview-environment.test-utils";

const { host, writerFingerprint } = await previewAction(
  "provider-inventory.test-utils"
);

export const databaseFor = (pr: number, environmentId: string) => ({
  secretId: `${environmentId}-database`,
  version: "4",
  endpoint: writerFingerprint(pr),
  neonProjectId: "integration-project",
  neonBranchId: `br-pr-${pr}`,
});

// The caller, frontend and API start with separate inputs. Only the two
// synthetic HTTP requests connect them. The service env is the actual
// revision the protected inventory reads, not a proof assembled for the test.
interface Revision {
  name: string;
  service: string;
  containers: [
    {
      env: {
        name: string;
        value?: string;
        valueSource?: { secretKeyRef?: { secret: string; version: string } };
      }[];
    },
  ];
}

type ReadVersion = (name: string) => Uint8Array | undefined;

// Model Cloud Run resolving the version in the template. The host cannot
// select a record from PR, head or deployment fields in its environment.
export const revisionEnvironment = (
  revision: Revision,
  readVersion: ReadVersion
) => {
  const values = revision.containers[0].env;
  const pins = values.filter(
    (item) => item.name === previewRuntimeBindingVariable
  );
  const pin = pins[0]?.valueSource?.secretKeyRef;
  if (
    pins.length !== 1 ||
    !pin ||
    pin.version !== "1" ||
    pins[0]?.value !== undefined
  )
    throw new Error("Missing runtime pin");
  const secret = pin.secret.includes("/")
    ? sandboxSecretIdFromName(pin.secret)
    : pin.secret;
  if (!secret) throw new Error("Foreign runtime pin");
  const bytes = readVersion(
    `projects/${previewSandboxProjectNumber}/secrets/${secret}/versions/1`
  );
  if (!bytes) throw new Error("Missing runtime version");
  return {
    ...Object.fromEntries(
      values
        .filter(
          (item) =>
            item.name !== "DATABASE_URL" &&
            item.name !== previewApplicationSettingsVariable &&
            item.name !== previewRuntimeBindingVariable
        )
        .map(({ name, value }) => [name, value])
    ),
    [previewRuntimeBindingVariable]: new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes),
    K_SERVICE: revision.service.split("/").at(-1),
    K_REVISION: revision.name.split("/").at(-1),
  };
};

/** One independent in-memory handoff per rollout. Repeated roles must agree. */
export const runtimeDelivery = (versions = new Map<string, Uint8Array>()) => {
  let original: Uint8Array | undefined;
  const read = () => {
    if (!original) throw new Error("Missing controller handoff");
    return original.slice();
  };
  return {
    accept(bytes: Uint8Array) {
      const binding = decodePreviewEnvironmentBinding(bytes);
      if (!binding) return false;
      const name = previewDeploymentRecordName(
        binding.expected.prNumber,
        binding.deployment.id
      );
      if (!name) return false;
      if (original)
        return (
          original.length === bytes.length &&
          original.every((value, index) => value === bytes[index])
        );
      if (versions.has(name)) return false;
      original = bytes.slice();
      versions.set(name, bytes.slice());
      return true;
    },
    get record() {
      return read();
    },
    frontend: read,
    api: (name: string) => versions.get(name)?.slice(),
  };
};

export const serveFrontend = (
  pr: number,
  commitSha: string,
  revision: Revision,
  deploymentId = `dpl_${pr}x${commitSha.slice(0, 6)}`,
  runtime?: Pick<ReturnType<typeof runtimeDelivery>, "api" | "frontend">
) => {
  const expected = {
    prNumber: pr,
    headRef: `feat/pr-${pr}`,
    commitSha,
    deploymentId,
    neonBranchId: `br-pr-${pr}`,
    databaseEndpoint: writerFingerprint(pr),
  };
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing synthetic target");
  const { desired, generation } = identity;
  const database = databaseFor(pr, desired.environment_id);
  const databaseUrl = Redacted.make(
    `postgresql://ep-pr-${pr}.eu-central-1.aws.neon.tech/neondb`
  );
  const deploymentOrigin = `https://${host(pr, commitSha)}`;
  // Only standalone probe tests assemble their own trusted record.
  // Never repair a missing or invalid record supplied by a controller.
  const source =
    runtime ??
    (() => {
      const bytes = encodePreviewEnvironmentBinding({
        expected,
        deployment: { id: deploymentId, origin: deploymentOrigin },
      });
      if (!bytes) throw new Error("Invalid synthetic binding");
      const delivery = runtimeDelivery();
      if (!delivery.accept(bytes)) throw new Error("Missing runtime delivery");
      return delivery;
    })();
  const runtimeEnv = revisionEnvironment(revision, source.api);
  const apiTarget = decodePreviewEnvironmentBinding(
    new TextEncoder().encode(runtimeEnv[previewRuntimeBindingVariable])
  );
  const webTarget = decodePreviewEnvironmentBinding(source.frontend());
  if (!apiTarget || !webTarget) throw new Error("Invalid controller handoff");
  const api = HttpRouter.toWebHandler(
    previewProbeRoute({
      expected: apiTarget.expected,
      databaseUrl,
      env: runtimeEnv,
    }),
    { disableLogger: true }
  );
  const frontend = previewFrontendRoute(
    {
      expected: webTarget.expected,
      deploymentOrigin: webTarget.deployment.origin,
      databaseUrl,
      env: {
        VERCEL_ENV: "preview",
        VERCEL_GIT_PROVIDER: "github",
        VERCEL_GIT_REPO_ID: "1015951989",
        VERCEL_URL: host(pr, commitSha),
        VERCEL_DEPLOYMENT_ID: expected.deploymentId,
        VERCEL_GIT_COMMIT_REF: expected.headRef,
        VERCEL_GIT_COMMIT_SHA: commitSha,
      },
    },
    ({ url, init, invoker, audience }) => {
      const service = desired.resources.service_origins.api;
      const tagged = service.replace(
        "https://",
        `https://${desired.version.revision_tag}---`
      );
      if (
        url !== tagged + previewProbePath ||
        audience !== service ||
        invoker !== desired.resources.service_accounts["frontend-invoker"]
      ) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return api.handler(new Request(url, init));
    }
  );
  const calls: string[] = [];
  const sendFrontend = (url: string, init: RequestInit) => {
    calls.push(url);
    return frontend(new Request(url, init));
  };
  const observed = (flows: string) => ({
    state: "observed",
    pr_number: pr,
    head_sha: commitSha,
    generation,
    flows,
    run_e2e: flows !== "none",
  });
  return {
    observed,
    generation,
    origin: deploymentOrigin,
    database,
    sendFrontend,
    calls,
    dispose: api.dispose,
    url: deploymentOrigin + previewProbePath,
  };
};
