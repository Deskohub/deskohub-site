/**
 * Who owns each piece of the Workspace Google Cloud surface (#1452). One
 * owner per workload or field: Alchemy for everything the stack declares,
 * through a beta.87 GCP resource or, where beta.87 cannot send a field, a
 * resource of this package; the owner bootstrap for identity and state, the
 * release flow for the release record in the state bucket, and deferred
 * items with the reason they wait.
 */
export type SurfaceOwner =
  | {
      readonly kind: "alchemy";
      /** The beta.87 or package resource type that declares it. */
      readonly resourceType: string;
    }
  | { readonly kind: "owner-bootstrap"; readonly path: string }
  /** The fenced release flow that owns the record and drives service apply. */
  | { readonly kind: "release-flow"; readonly path: string }
  | { readonly kind: "deferred"; readonly reason: string };

export interface SurfaceItem {
  readonly capability: string;
  readonly owner: SurfaceOwner;
}

const alchemy = (resourceType: string) =>
  ({ kind: "alchemy", resourceType }) as const;
const bootstrap = {
  kind: "owner-bootstrap",
  path: "packages/workspace-infrastructure/scripts/bootstrap-production-wif.sh",
} as const;

export const workspaceSurfaceClassification: ReadonlyArray<SurfaceItem> = [
  {
    capability: "Artifact Registry image repository",
    owner: alchemy("GCP.ArtifactRegistry.Repository"),
  },
  {
    capability:
      "Per-PR immutable image repository in the preview registry stack",
    owner: alchemy("GCP.ArtifactRegistry.Repository"),
  },
  {
    capability: "Cloud Run API service, revision and traffic",
    owner: alchemy("GCP.Run.Service"),
  },
  {
    capability: "Cloud Run private tasks and scheduler workers",
    owner: alchemy("GCP.Run.Service"),
  },
  {
    capability:
      "Cloud Run public webhooks service with its invoker IAM check disabled",
    owner: alchemy("GCP.Run.Service"),
  },
  {
    capability: "Webhooks custom domain mapping",
    owner: alchemy("DeskohubWorkspace.CloudRunDomainMapping"),
  },
  {
    capability:
      "API and worker invoker, tasks invoker actAs and secret accessor IAM grants",
    owner: alchemy("GCP.IAM.Member"),
  },
  {
    capability: "Cloud Tasks queues",
    owner: alchemy("GCP.CloudTasks.Queue"),
  },
  {
    capability: "Cloud Scheduler jobs",
    owner: alchemy("GCP.CloudScheduler.Job"),
  },
  {
    capability: "Mobile updates bucket",
    owner: alchemy("GCP.Storage.Bucket"),
  },
  {
    capability: "RPC typed failure log counter",
    owner: alchemy("GCP.Logging.Metric"),
  },
  {
    capability: "Cloud Monitoring alert policies",
    owner: alchemy("GCP.Monitoring.AlertPolicy"),
  },
  {
    capability:
      "GitHub and Vercel workload identity pools, providers and service accounts",
    owner: bootstrap,
  },
  { capability: "Versioned Alchemy state bucket", owner: bootstrap },
  {
    capability:
      "Shared preview state bucket, Vercel workload identity pool and provider",
    owner: {
      kind: "owner-bootstrap",
      path: "packages/workspace-infrastructure/scripts/preview-sandbox.mjs",
    },
  },
  {
    capability: "Webhooks domain ownership verification and DNS records",
    owner: {
      kind: "deferred",
      reason:
        "The domain's DNS host is outside the stack; the owner verifies the domain for the deployer and creates the records the mapping reports.",
    },
  },
  {
    capability: "Secret Manager secrets and versions",
    owner: {
      kind: "deferred",
      reason:
        "Values are entered by their owners in Secret Manager; the stack only references pinned versions and grants access.",
    },
  },
  {
    capability: "Mobile updates bucket retention lock",
    owner: {
      kind: "deferred",
      reason:
        "beta.87 Storage.Bucket has no retention or object-lock props; decide the owner before production mobile delivery.",
    },
  },
  {
    capability: "Release record and fenced service apply",
    owner: {
      kind: "release-flow",
      path: "packages/workspace-infrastructure/src/release",
    },
  },
  {
    capability:
      "Artifact Registry rollback pin tags (`pinned-<digest hex>`) on the images a release may still run",
    owner: {
      kind: "release-flow",
      path: "packages/workspace-infrastructure/src/release/release-image-pins.ts",
    },
  },
  {
    capability: "Project billing budget",
    owner: {
      kind: "deferred",
      reason:
        "Billing-account permissions stay with the billing owner; the sandbox records approved spend and teardown in its stack config.",
    },
  },
];
