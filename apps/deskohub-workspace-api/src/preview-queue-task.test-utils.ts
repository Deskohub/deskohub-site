import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import {
  type PreviewRole,
  previewDatabaseEndpoint,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Redacted } from "effect";

// Synthetic Neon URL, worker hosts and signing keys: no real endpoint or
// credential, and no request leaves the test.
export const databaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-queue-task-1.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const databaseEndpoint = previewDatabaseEndpoint(databaseUrl);
if (!databaseEndpoint) throw new Error("synthetic URL must parse");

export const targetFor = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-preview-queue-task",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_SyntheticQueueTask",
  neonBranchId: "br-synthetic-queue-task",
  databaseEndpoint,
  ...overrides,
});

export const own = targetFor();
/** Another PR built from the same head commit. */
export const sibling = targetFor({
  prNumber: 1879,
  deploymentId: "dpl_SyntheticSibling",
  neonBranchId: "br-synthetic-sibling",
});
/** The same PR after a later push. */
export const later = targetFor({
  commitSha: "b".repeat(40),
  deploymentId: "dpl_SyntheticQueueTaskLater",
});

export const identityOf = (expected: PreviewProofTarget) => {
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("synthetic target must resolve");
  return identity;
};

/** The settings Cloud Run gives the role's revision. */
export const envFor = (
  expected: PreviewProofTarget,
  role: PreviewRole = "tasks-worker"
): Record<string, string> => {
  const { desired, workerOrigin } = identityOf(expected);
  const service = desired.resources.services[role];
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${desired.version.revision_tag}`,
    PORT: "8080",
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: desired.branch.backend_branch_tag,
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  };
};

export const inputFor = (
  expected = own,
  overrides: { env?: Record<string, string | undefined> } = {}
) => ({
  expected,
  env: overrides.env ?? envFor(expected),
  databaseUrl: Redacted.make(databaseUrl),
});

const rsaKey = () =>
  crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );

export const signer = await rsaKey();
export const foreignSigner = await rsaKey();

const base64Url = (value: Uint8Array | object) =>
  Buffer.from(
    value instanceof Uint8Array
      ? value
      : new TextEncoder().encode(JSON.stringify(value))
  ).toString("base64url");

/**
 * A Google-shaped OIDC token, by default from `expected`'s tasks invoker for
 * its untagged tasks worker audience.
 */
export const tokenFor = async (
  claims: Record<string, unknown> = {},
  { expected = own, key = signer.privateKey } = {}
) => {
  const { resources } = identityOf(expected).desired;
  const now = Math.floor(Date.now() / 1000);
  const signingInput = `${base64Url({ alg: "RS256", typ: "JWT" })}.${base64Url({
    iss: "https://accounts.google.com",
    aud: resources.service_origins["tasks-worker"],
    email: resources.service_accounts["tasks-invoker"],
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...claims,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
};

export const validToken = await tokenFor();

/** Marks the payload so a test can tell whether it was logged. */
export const payload = { version: 1, marker: "synthetic-payload-marker" };

const topicPath = (topic: string) =>
  Object.hasOwn(workspaceQueueTopics, topic)
    ? workspaceQueueTopics[topic as keyof typeof workspaceQueueTopics]
    : `/api/queues/workspace/${topic}`;

/** The Cloud Tasks delivery `expected`'s queue for `topic` sends. */
export const taskRequest = (
  topic: string,
  init: {
    readonly expected?: PreviewProofTarget;
    readonly url?: string;
    readonly method?: string;
    readonly headers?: Record<string, string | undefined>;
    readonly body?: string;
  } = {}
) => {
  const identity = identityOf(init.expected ?? own);
  const queueId = new Map<string, string>(
    Object.entries(identity.desired.resources.queues)
  ).get(topic);
  const headers = new Headers();
  for (const [name, value] of Object.entries({
    authorization: `Bearer ${validToken}`,
    "content-type": "application/json",
    "x-cloudtasks-queuename": queueId,
    "x-cloudtasks-taskname": "task-7",
    "x-cloudtasks-taskretrycount": "2",
    [previewGenerationHeader]: identity.generation,
    ...init.headers,
  })) {
    if (value !== undefined) headers.set(name, value);
  }
  const method = init.method ?? "POST";
  return new Request(
    init.url ?? `${identity.workerOrigin}${topicPath(topic)}`,
    {
      method,
      headers,
      body:
        method === "GET" ? undefined : (init.body ?? JSON.stringify(payload)),
    }
  );
};
