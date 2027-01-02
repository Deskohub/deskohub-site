import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PreviewRole,
  previewDatabaseEndpoint,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { ConfigProvider, Redacted } from "effect";

export const runtimeFor = (prNumber: number, role: PreviewRole = "api") => {
  const url = `postgresql://synthetic:synthetic@ep-synthetic-proof-${prNumber}.eu-central-1.aws.neon.tech/neondb?sslmode=require`;
  const databaseEndpoint = previewDatabaseEndpoint(url);
  if (!databaseEndpoint) throw new Error("Missing test endpoint");
  const expected = {
    prNumber,
    headRef: `test/pr-${prNumber}`,
    commitSha: "a".repeat(40),
    deploymentId: `dpl_Synthetic${prNumber}`,
    neonBranchId: `br-synthetic-${prNumber}`,
    databaseEndpoint,
  };
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing test identity");
  const { desired, workerOrigin } = identity;
  const service = desired.resources.services[role];
  const env = {
    K_SERVICE: service,
    K_REVISION: `${service}-${desired.version.revision_tag}`,
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: desired.branch.backend_branch_tag,
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    WORKSPACE_TASKS_AUDIENCE: "https://ignored.example.test",
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: "ignored",
  };
  return {
    input: { role, expected, env, databaseUrl: Redacted.make(url) },
    resources: desired.resources,
    generation: identity.generation,
    workerOrigin,
  };
};

export type Runtime = ReturnType<typeof runtimeFor>;
export type Settings = Record<string, string | undefined>;

export const bindingFor = ({ input }: Runtime) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected: { ...input.expected },
    deployment: {
      id: input.expected.deploymentId,
      origin: `https://deskohub-synthetic-${input.expected.prNumber}.vercel.app`,
    },
  });
  if (!bytes) throw new Error("the synthetic binding must encode");
  return bytes;
};

export const runtimeSettingsFor = ({ input }: Runtime): Settings => ({
  ...input.env,
  DATABASE_URL: Redacted.value(input.databaseUrl),
});

export const configured = (settings: Settings) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown(
      Object.fromEntries(
        Object.entries(settings).filter(([, value]) => value !== undefined)
      )
    )
  );

export const observingConfig = (settings: Readonly<Settings>) => {
  const observedConfigKeys = new Set<string>();
  const provider = ConfigProvider.fromEnvRecord(settings).pipe(
    ConfigProvider.mapInput((path) => {
      observedConfigKeys.add(path.join("."));
      return path;
    })
  );
  return {
    observedConfigKeys,
    layer: ConfigProvider.layer(provider),
  };
};

export const withAmbientEnv = async <A>(
  overrides: Readonly<Settings>,
  run: () => Promise<A>
): Promise<A> => {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};
