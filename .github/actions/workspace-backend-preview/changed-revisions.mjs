// Read-only Cloud Run check of one PR's retained revisions across pushes.
//
// `verifyChangedRevisions` answers whether, while an incoming head replaces
// a PR's earlier verified heads one service at a time, the sandbox region
// holds exactly what that rollout leaves behind: the surviving roles'
// services, every historical head's revision of each surviving service and
// the incoming revision of each service already moved, and nothing else of
// the PR or claiming to be. It then reads each superseded revision directly
// and checks it is still bound to the approved head it was verified at.
//
// It sends bounded GET requests only, refuses redirects, derives every name
// and URL from the canonical desired environment and never follows one a
// response carries. The serving revision of each role (the latest verified
// head for an unmoved role, the incoming head for a moved one), traffic,
// invokers and service state are another reader's concern.
import {
  previewEnvironmentLabels,
  previewSandboxProject,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { checkServiceRevision, previewServiceRoles } from "./cloud-run-inventory.mjs";
import { holdsExactRunResources } from "./cloud-run-residue.mjs";
import { sandboxRunRegion } from "./cloud-run-resources.mjs";
import {
  accessTokenPattern,
  copyDataFields,
  denseDataArray,
  isObject,
} from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { readResource } from "./provider-read.mjs";
import { copyRolloutHistory } from "./rollout-history.mjs";

/** The order a push moves the PR's services to its incoming head. */
export const previewRolloutOrder = Object.freeze(["tasks-worker", "scheduler-worker", "api"]);

const parallelReads = 4;
// Every preview revision pins the database secret's first version.
const databaseSecretVersion = "1";
const api = "https://run.googleapis.com/v2";

/**
 * The validated inputs, or undefined. Heads of one PR and branch share their
 * Neon branch and writer endpoint; no two heads, revision tags or
 * deployments of the PR may collide, the incoming head included.
 */
const scopeOf = ({ desired, accessToken, request, history, through, roles }) => {
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    canonical.resources.project !== previewSandboxProject ||
    canonical.resources.region !== sandboxRunRegion ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function"
  ) {
    return;
  }
  const heads = copyRolloutHistory(history, canonical.version.head_sha);
  if (!heads) return;
  if (through !== null && (typeof through !== "string" || !previewRolloutOrder.includes(through))) return;
  const moved = through === null ? [] : previewRolloutOrder.slice(0, previewRolloutOrder.indexOf(through) + 1);
  const surviving = denseDataArray(roles, previewServiceRoles.length);
  if (
    !surviving ||
    !surviving.every((role) => typeof role === "string" && previewServiceRoles.includes(role)) ||
    new Set(surviving).size !== surviving.length ||
    (through !== "api" && surviving.length !== previewServiceRoles.length)
  ) {
    return;
  }
  return { desired: canonical, accessToken, request, heads, moved, surviving };
};

const revisionId = (desired, role, sha) => `${desired.resources.services[role]}-c-${sha.slice(0, 16)}`;

/**
 * Whether a superseded revision is still exactly the one its approved head
 * deployed: every shared revision check, then that head's image, bindings,
 * branch, database pin and no volume, deletion or expiry.
 */
const supersededRevisionHolds = async ({ desired, accessToken, request }, role, head) => {
  const id = revisionId(desired, role, head.head_sha);
  const { project, region, services } = desired.resources;
  const url = `${api}/projects/${project}/locations/${region}/services/${services[role]}/revisions/${id}`;
  const revision = await readResource(request, accessToken, url, { reason: "cloud-run-unreadable" });
  if (!isObject(revision) || revision.deleteTime !== undefined || revision.expireTime !== undefined) return false;
  const { bindings, digest } = checkServiceRevision(revision, { role, desired, revisionId: id });
  return (
    (revision.volumes === undefined || (Array.isArray(revision.volumes) && revision.volumes.length === 0)) &&
    digest === head.image_digest &&
    bindings.commit === head.head_sha &&
    bindings.deployment === head.deployment_id &&
    bindings.neonBranch === head.database_branch_id &&
    bindings.databaseEndpoint === head.writer_endpoint &&
    bindings.branchTag === desired.branch.backend_branch_tag &&
    bindings.databaseVersion === databaseSecretVersion &&
    revision.labels[previewEnvironmentLabels.commit] === head.head_sha
  );
};

/** Whether every check holds, with at most `parallelReads` in flight. */
const allHold = async (checks) => {
  let next = 0;
  let holds = true;
  const worker = async () => {
    while (holds && next < checks.length) {
      const check = checks[next++];
      if (!(await check().catch(() => false))) holds = false;
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallelReads, checks.length) }, worker));
  return holds;
};

/**
 * Whether the sandbox region holds exactly one PR's retained Cloud Run
 * services and revisions while its incoming head rolls out, and each
 * superseded revision is still bound to its approved head. False on any
 * invalid input, before any request, and on any doubt. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   history: readonly { head_sha: string, deployment_id: string, image_digest: string, database_branch_id: string, writer_endpoint: string }[],
 *   through: null | "tasks-worker" | "scheduler-worker" | "api",
 *   roles: readonly ("api" | "tasks-worker" | "scheduler-worker")[],
 * }} options `history` lists the PR's earlier verified heads, oldest first;
 *   `through` names the last service moved to `desired`'s head, in
 *   `previewRolloutOrder`, or null; `roles` lists every service still
 *   deployed, all three unless every service has moved.
 * @returns {Promise<boolean>}
 */
export const verifyChangedRevisions = async (options) => {
  try {
    const input = copyDataFields(options, ["desired","accessToken","request","history","through","roles"]);
    const scope = input && scopeOf(input);
    if (!scope) return false;
    const { desired, heads, moved, surviving } = scope;
    const services = new Map();
    const revisions = new Map();
    const superseded = [];
    for (const role of surviving) {
      const service = desired.resources.services[role];
      const isMoved = moved.includes(role);
      services.set(service, undefined);
      heads.forEach((head, index) => {
        revisions.set(`${service}/${revisionId(desired, role, head.head_sha)}`, head.head_sha);
        if (isMoved || index < heads.length - 1) superseded.push(() => supersededRevisionHolds(scope, role, head));
      });
      if (isMoved) {
        revisions.set(`${service}/${revisionId(desired, role, desired.version.head_sha)}`, desired.version.head_sha);
      }
    }
    const read = { desired, accessToken: scope.accessToken, request: scope.request };
    const [listed, retained] = await Promise.all([
      holdsExactRunResources(read, { services, revisions }).catch(() => false),
      allHold(superseded),
    ]);
    return listed === true && retained === true;
  } catch {
    return false;
  }
};
