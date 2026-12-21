// Read-only Cloud Run inventory for on-demand Workspace previews.
//
// `observePreviewServices` answers the `services` part of a
// `PreviewEnvironmentObservation` (packages/workspace-cloud-run) for one PR.
// It reads only the PR's own three services in the fixed sandbox project and
// region, by the exact names the canonical desired environment derives from
// the repository and PR. It sends GET requests only, refuses redirects, never
// lists services, never follows a URL a response carries and never reads a
// secret value: it checks secret references by name and pinned version.
//
// Per role it reports:
// - `absent` only when Cloud Run affirms NOT_FOUND for the exact service;
// - `present` when the service serves one revision of this environment, with
//   the actual commit, image digest, Vercel deployment, Neon branch, branch
//   tag, database secret version and database endpoint fingerprint that
//   revision is bound to, and for the tasks-worker the sha256 of the
//   frontend origin it calls back, unchecked against any origin here, the service's own uid, generation and create time
//   exactly as Cloud Run reports them (unchecked here: only a reuse gate
//   relies on them, and validates them itself), and `ready` only when that
//   revision is routed, tagged, ready and privately invokable at its commit;
//   Every role must also pin, by name and never by payload, version 1 of
//   the runtime secret of the revision's own deployment; api and tasks-worker
//   must pin version 1 of the PR's settings secret in
//   `WORKSPACE_PREVIEW_APPLICATION_SETTINGS`, while scheduler-worker must
//   never carry that env binding (distinct from the worker Google service
//   account it shares with tasks-worker) and no other environment variable or
//   volume may reference that secret. Individual settings or origin overrides
//   are rejected on every role in every form so trusted startup builds only
//   those verified settings and derives the current origin from the runtime
//   record;
// - `unknown` with a fixed reason for anything unreadable, foreign,
//   conflicting, ambiguous, public or malformed. Provider messages, origins
//   and extra labels never leave this module.
import { isPreviewApplicationSetting, previewApplicationSettingsVariable as applicationSettingsVariable } from "../../../packages/workspace-cloud-run/src/preview-application-settings.mjs";
import {
  pilotCallbackOriginVariable,
  previewCallbackOriginFingerprintVariable,
  previewDeploymentSecret,
  previewRuntimeBindingVariable,
  previewEnvironmentLabels,
  previewServiceAccounts,
  previewEnvironmentSecretId,
  previewRevisionTag,
  previewSandboxProject as project,
  sandboxSecretIdFromName,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { absent, accessTokenPattern, databaseEndpointPattern, digestPattern, hexDigestPattern, secretVersionPattern, fail, isObject, isString, present, Unknown, unknown } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { branchIdPattern, deploymentPattern, shaPattern } from "./target.mjs";

const api = "https://run.googleapis.com/v2";

/** The roles a preview environment runs, in the planner's order. */
export const previewServiceRoles = Object.keys(previewServiceAccounts);

/**
 * Plain container settings that bind a revision to one PR head. The same
 * names the manual pilot binds (packages/workspace-infrastructure
 * `targetEnvironment`); each must appear exactly once as a literal value.
 */
export const previewBindingEnvironment = {
  role: "WORKSPACE_SERVICE_ROLE",
  stage: "WORKSPACE_DEPLOYMENT_STAGE",
  commit: "WORKSPACE_PREVIEW_COMMIT_SHA",
  deployment: "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
  branchTag: "WORKSPACE_PREVIEW_BRANCH_TAG",
  neonBranch: "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
  workerOrigin: "WORKSPACE_PREVIEW_WORKER_ORIGIN",
  databaseEndpoint: "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
};

const branchTagPattern = /^b-[0-9a-f]{12}$/;
const generationPattern = /^[0-9]{1,19}$/;
const sandboxAccount = /^serviceAccount:([a-z][a-z0-9-]{4,28}[a-z0-9])@deskohub-workspace-sandbox\.iam\.gserviceaccount\.com$/;
const ownedLabelKeys = Object.values(previewEnvironmentLabels);
const applicationSettingsRoles = new Set(["api", "tasks-worker"]);
const settingsSecretIdOf = (desired) =>
  previewEnvironmentSecretId(desired.environment_id, "settings");
const isForbiddenOverrideVariable = (name) =>
  isPreviewApplicationSetting(name) ||
  name === "WORKSPACE_PUBLIC_ORIGIN" ||
  name === "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID";

const read = async (request, accessToken, path) => {
  let response;
  try {
    response = await request(`${api}/${path}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "Deskohub-Workspace-Preview-Inventory",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return fail("cloud-run-unreadable");
  }
  let body;
  try {
    body = await response.json();
  } catch {
    return fail("cloud-run-unreadable");
  }
  if (response.status === 404) {
    // Absence counts only when Cloud Run itself says NOT_FOUND.
    return body?.error?.status === "NOT_FOUND" && body?.error?.code === 404
      ? undefined
      : fail("cloud-run-unreadable");
  }
  if (response.status !== 200 || !isObject(body)) {
    return fail("cloud-run-unreadable");
  }
  return body;
};

const lastSegment = (value, prefix) => {
  if (!isString(value)) return undefined;
  if (!value.includes("/")) return value;
  return value.startsWith(`${prefix}/`) && !value.slice(prefix.length + 1).includes("/")
    ? value.slice(prefix.length + 1)
    : fail("service-conflicting");
};

const readyCondition = (conditions) =>
  Array.isArray(conditions) &&
  conditions.some(
    (condition) =>
      isObject(condition) &&
      condition.type === "Ready" &&
      condition.state === "CONDITION_SUCCEEDED"
  );

const sameGeneration = (resource) =>
  generationPattern.test(String(resource.generation ?? "")) &&
  String(resource.generation) === String(resource.observedGeneration ?? "");

/** The ownership labels, exactly as the resource carries them, and no others. */
const ownedLabels = (labels) =>
  Object.fromEntries(
    ownedLabelKeys.flatMap((key) =>
      isObject(labels) && typeof labels[key] === "string" ? [[key, labels[key]]] : []
    )
  );

const ownedBy = (labels, desired) =>
  isObject(labels) &&
  Object.entries(desired.resources.labels).every(
    ([key, value]) => labels[key] === value
  );

/** Whether `item` holds `key` only through its prototype. */
const inherits = (item, key) => key in item && !Object.hasOwn(item, key);

/** The one plain value of each binding variable; malformed on any doubt. */
const bindingsOf = (container, desired, role) => {
  const env = container.env ?? [];
  if (!Array.isArray(env)) return fail("service-malformed");
  const settingsSecretId = settingsSecretIdOf(desired);
  const seen = new Map();
  for (const item of env) {
    if (
      !isObject(item) ||
      inherits(item, "name") ||
      inherits(item, "value") ||
      inherits(item, "valueSource") ||
      !isString(item.name) ||
      seen.has(item.name)
    ) {
      return fail("service-malformed");
    }
    // Checked by name before any value: these settings are refused in every
    // form, plain, empty or secret.
    if (
      item.name === pilotCallbackOriginVariable ||
      (item.name === previewCallbackOriginFingerprintVariable && role !== "tasks-worker") ||
      (item.name === applicationSettingsVariable && !applicationSettingsRoles.has(role)) ||
      isForbiddenOverrideVariable(item.name)
    ) {
      return fail("service-conflicting");
    }
    const source = item.valueSource;
    if (source === undefined) {
      // Cloud Run omits an empty literal value.
      seen.set(item.name, { value: item.value ?? "" });
      continue;
    }
    if ("value" in item || !isObject(source) || inherits(source, "secretKeyRef")) {
      return fail("service-malformed");
    }
    checkSecretReference(source.secretKeyRef, desired, item.name, settingsSecretId);
    seen.set(item.name, { secret: source.secretKeyRef });
  }
  const plain = (name) => {
    const entry = seen.get(name);
    return isString(entry?.value) ? entry.value : fail("service-malformed");
  };
  const database = seen.get("DATABASE_URL")?.secret;
  if (
    !database ||
    secretIdOf(database.secret) !==
      previewEnvironmentSecretId(desired.environment_id, "database")
  ) {
    return fail("service-unscoped");
  }
  // The database pin is reported, so it must already be canonical: a string
  // of positive digits, never a coerced number or a padded spelling.
  if (typeof database.version !== "string" || !secretVersionPattern.test(database.version)) {
    return fail("service-unscoped");
  }
  // Checked against the validated deployment and role once every other guard holds.
  const runtimeBinding = seen.get(previewRuntimeBindingVariable)?.secret;
  const applicationSettings = seen.get(applicationSettingsVariable)?.secret;
  const callbackOriginDigest =
    role === "tasks-worker" ? plain(previewCallbackOriginFingerprintVariable) : undefined;
  if (callbackOriginDigest !== undefined && !hexDigestPattern.test(callbackOriginDigest)) {
    return fail("service-malformed");
  }
  return {
    runtimeBinding,
    applicationSettings,
    databaseVersion: database.version,
    role: plain(previewBindingEnvironment.role),
    stage: plain(previewBindingEnvironment.stage),
    commit: plain(previewBindingEnvironment.commit),
    deployment: plain(previewBindingEnvironment.deployment),
    branchTag: plain(previewBindingEnvironment.branchTag),
    neonBranch: plain(previewBindingEnvironment.neonBranch),
    workerOrigin: plain(previewBindingEnvironment.workerOrigin),
    databaseEndpoint: plain(previewBindingEnvironment.databaseEndpoint),
    ...(role === "tasks-worker" ? { callbackOriginDigest } : {}),
  };
};

const secretIdOf = (secret) => {
  if (!isString(secret)) return undefined;
  // Cloud Run also allows a short reference in the service's own project.
  return /^[A-Za-z0-9_-]{1,255}$/.test(secret) ? secret : sandboxSecretIdFromName(secret);
};

/**
 * The runtime binding must name, in a spelling DATABASE_URL may use, the
 * runtime secret of `deployment` itself, a validated deployment ID, at the
 * literal version "1": never an alias, another deployment's secret or
 * another PR's.
 */
const checkRuntimeBinding = (reference, desired, deployment) => {
  // A missing or plain binding names no secret at all.
  if (reference === undefined) return fail("service-unscoped");
  if (!Object.hasOwn(reference, "secret") || !Object.hasOwn(reference, "version")) {
    return fail("service-malformed");
  }
  if (
    secretIdOf(reference.secret) !== previewDeploymentSecret(desired.environment_id, deployment).secretId ||
    reference.version !== "1"
  ) {
    return fail("service-unscoped");
  }
};

/**
 * API and tasks-worker must pin, in a spelling DATABASE_URL may use,
 * version "1" of the PR's own settings secret in
 * `WORKSPACE_PREVIEW_APPLICATION_SETTINGS`; scheduler-worker must never
 * carry that env binding (distinct from the worker Google service account it
 * shares with tasks-worker) or reference that secret.
 */
const checkApplicationSettings = (reference, desired, role) => {
  if (!applicationSettingsRoles.has(role)) return;
  // A missing or plain variable names no secret at all.
  if (reference === undefined) return fail("service-unscoped");
  if (!Object.hasOwn(reference, "secret") || !Object.hasOwn(reference, "version")) {
    return fail("service-malformed");
  }
  if (
    secretIdOf(reference.secret) !== settingsSecretIdOf(desired) ||
    reference.version !== "1"
  ) {
    return fail("service-unscoped");
  }
};

/** Every secret a revision names must be the PR's own, at a pinned version. */
const checkSecretReference = (reference, desired, variableName, settingsSecretId) => {
  if (!isObject(reference) || inherits(reference, "secret") || inherits(reference, "version")) {
    return fail("service-malformed");
  }
  const id = secretIdOf(reference.secret);
  if (
    !id ||
    !id.startsWith(desired.resources.secret_prefix) ||
    (id === settingsSecretId && variableName !== applicationSettingsVariable) ||
    typeof reference.version !== "string" ||
    !secretVersionPattern.test(reference.version)
  ) {
    return fail("service-unscoped");
  }
};

const checkVolumes = (volumes, desired) => {
  if (volumes === undefined) return;
  if (!Array.isArray(volumes)) return fail("service-malformed");
  const settingsSecretId = settingsSecretIdOf(desired);
  for (const volume of volumes) {
    if (!isObject(volume) || inherits(volume, "secret")) return fail("service-malformed");
    if (volume.secret === undefined) continue;
    if (
      !isObject(volume.secret) ||
      inherits(volume.secret, "secret") ||
      inherits(volume.secret, "items")
    ) {
      return fail("service-malformed");
    }
    const id = secretIdOf(volume.secret.secret);
    const items = volume.secret.items;
    if (
      !id ||
      !id.startsWith(desired.resources.secret_prefix) ||
      id === settingsSecretId ||
      !Array.isArray(items) ||
      items.length === 0 ||
      !items.every(
        (item) =>
          isObject(item) &&
          !inherits(item, "version") &&
          typeof item.version === "string" &&
          secretVersionPattern.test(item.version)
      )
    ) {
      return fail("service-unscoped");
    }
  }
};

/**
 * Whether the policy keeps the service private and admits the role's own
 * invoker. Public members or another environment's accounts are a conflict,
 * not a stale state.
 */
const invokerReady = (policy, role, desired) => {
  if (!isObject(policy)) return fail("iam-unreadable");
  const { bindings = [] } = policy;
  if (!Array.isArray(bindings)) return fail("iam-unreadable");
  const ownAccounts = new Set(
    Object.values(desired.resources.service_accounts).map(
      (email) => `serviceAccount:${email}`
    )
  );
  let granted = false;
  const wanted = `serviceAccount:${desired.resources.service_accounts[previewServiceAccounts[role].invoker]}`;
  for (const binding of bindings) {
    if (!isObject(binding) || !isString(binding.role) || !Array.isArray(binding.members) || !binding.members.length) {
      return fail("iam-unreadable");
    }
    for (const member of binding.members) {
      if (!isString(member)) return fail("iam-unreadable");
      if (member === "allUsers" || member === "allAuthenticatedUsers") {
        return fail("service-public");
      }
      const account = sandboxAccount.exec(member)?.[1];
      // A preview account of another PR must never invoke this one.
      if (account?.startsWith("wp-") && !ownAccounts.has(member)) {
        return fail("service-foreign-invoker");
      }
      if (binding.role !== "roles/run.invoker") continue;
      // A shared account or a different role of this same PR is also
      // outside this service's direct invocation boundary.
      if (member !== wanted) return fail("service-foreign-invoker");
      if (binding.condition === undefined) granted = true;
    }
  }
  return granted;
};

/** The one revision taking all default traffic. */
const servingOf = (statuses) => {
  if (!Array.isArray(statuses) || statuses.length === 0) {
    return fail("service-not-serving");
  }
  const tags = new Set();
  for (const entry of statuses) {
    if (
      !isObject(entry) ||
      entry.type !== "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION" ||
      !isString(entry.revision) ||
      (entry.percent !== undefined &&
        (!Number.isInteger(entry.percent) || entry.percent < 0 || entry.percent > 100)) ||
      (entry.tag !== undefined && (!isString(entry.tag) || tags.has(entry.tag)))
    ) {
      return fail("service-ambiguous");
    }
    if (entry.tag) tags.add(entry.tag);
  }
  const routed = statuses.filter((entry) => entry.percent > 0);
  const revisions = new Set(routed.map((entry) => entry.revision));
  const total = routed.reduce((sum, entry) => sum + entry.percent, 0);
  if (revisions.size !== 1 || total !== 100) return fail("service-ambiguous");
  const [revision] = revisions;
  return revision;
};

const taggedRevisionOrigin = (base, commitTag) => base.replace("https://", `https://${commitTag}---`);

/**
 * One revision of the PR's `role` service named `revisionId`, checked as a
 * revision of this environment: its exact name and service, ownership
 * labels, a single container from the PR's own image repository at a
 * digest, only the PR's own secrets and volumes, the role's runtime
 * identity, well-formed bindings to its own commit, branch and tagged
 * worker, and a revision ID and commit label at that commit. Only a
 * tasks-worker binds, and must bind, `callbackOriginDigest`; no role carries
 * the pilot's raw callback origin or any individual application settings or
 * origin override. Only api and tasks-worker bind, and must bind,
 * `WORKSPACE_PREVIEW_APPLICATION_SETTINGS` to version "1" of the PR's settings
 * secret; scheduler-worker must never carry that env binding (distinct from
 * the worker Google service account it shares with tasks-worker), and no other
 * variable or volume may reference that secret. Returns the bindings, image
 * digest and commit tag. Throws `Unknown` on any doubt.
 * The caller passes a canonical `desired` and a validated role.
 * @param {object} revision
 * @param {{ role: string, desired: object, revisionId: string }} scope
 */
export const checkServiceRevision = (revision, { role, desired, revisionId }) => {
  const id = desired.resources.services[role];
  const { project, region } = desired.resources;
  const fullName = `projects/${project}/locations/${region}/services/${id}`;
  if (
    !isObject(revision) ||
    revision.name !== `${fullName}/revisions/${revisionId}` ||
    (revision.service !== id && revision.service !== fullName)
  ) {
    return fail("service-conflicting");
  }
  if (!ownedBy(revision.labels, desired)) return fail("service-foreign");

  const containers = revision.containers;
  if (!Array.isArray(containers) || containers.length !== 1 || !isObject(containers[0])) {
    return fail("service-ambiguous");
  }
  checkVolumes(revision.volumes, desired);
  const [container] = containers;
  const { runtimeBinding, applicationSettings, ...bindings } = bindingsOf(container, desired, role);
  const [repository, digest, extra] = String(container.image ?? "").split("@");
  if (
    repository !== desired.resources.image_repository ||
    extra !== undefined ||
    !digestPattern.test(digest ?? "")
  ) {
    return fail("service-unscoped");
  }
  if (
    revision.serviceAccount !==
    desired.resources.service_accounts[previewServiceAccounts[role].runtime]
  ) {
    return fail("service-unscoped");
  }
  if (
    !shaPattern.test(bindings.commit) ||
    !deploymentPattern.test(bindings.deployment) ||
    !branchIdPattern.test(bindings.neonBranch) ||
    !databaseEndpointPattern.test(bindings.databaseEndpoint) ||
    !branchTagPattern.test(bindings.branchTag)
  ) {
    return fail("service-malformed");
  }
  const commitTag = previewRevisionTag(bindings.commit);
  // A stale but coherent revision must still point at its own tagged worker.
  if (bindings.workerOrigin !== taggedRevisionOrigin(desired.resources.service_origins["tasks-worker"], commitTag)) {
    return fail("service-conflicting");
  }
  if (
    bindings.role !== role ||
    bindings.stage !== "preview" ||
    revisionId !== `${id}-${commitTag}` ||
    revision.labels[previewEnvironmentLabels.commit] !== bindings.commit
  ) {
    return fail("service-conflicting");
  }
  // Checked last, so every other guard keeps its own reason.
  checkRuntimeBinding(runtimeBinding, desired, bindings.deployment);
  checkApplicationSettings(applicationSettings, desired, role);
  return { bindings, digest, commitTag };
};

const observeService = async ({ role, desired, accessToken, request }, mode) => {
  const id = desired.resources.services[role];
  const { project, region } = desired.resources;
  const parent = `projects/${project}/locations/${region}`;
  const fullName = `${parent}/services/${id}`;
  const service = await read(request, accessToken, fullName);
  if (service === undefined) return absent();
  if (service.name !== fullName) return fail("service-conflicting");
  if (service.deleteTime) return fail("service-not-serving");
  if (!ownedBy(service.labels, desired)) return fail("service-foreign");
  if (service.invokerIamDisabled === true) return fail("service-public");
  const origin = desired.resources.service_origins[role];
  if (service.uri !== origin && !(Array.isArray(service.urls) && service.urls.includes(origin))) {
    return fail("service-conflicting");
  }

  const statuses = service.trafficStatuses;
  const serving = servingOf(statuses);
  const revisionId = lastSegment(serving, `${fullName}/revisions`);
  const prefix = `${id}-c-`;
  if (!revisionId?.startsWith(prefix) || !/^[0-9a-f]{16}$/.test(revisionId.slice(prefix.length))) {
    return fail("service-conflicting");
  }

  const [revision, policy] = await Promise.all([
    read(request, accessToken, `${fullName}/revisions/${revisionId}`),
    read(request, accessToken, `${fullName}:getIamPolicy?options.requestedPolicyVersion=3`),
  ]);
  if (revision === undefined || revision.deleteTime) return fail("service-not-serving");
  if (policy === undefined) return fail("iam-unreadable");
  const { bindings, digest, commitTag } = checkServiceRevision(revision, { role, desired, revisionId });
  if (service.labels[previewEnvironmentLabels.commit] !== bindings.commit) {
    return fail("service-conflicting");
  }
  const labels = ownedLabels(service.labels);

  const latestReady = lastSegment(service.latestReadyRevision, `${fullName}/revisions`);
  const latestCreated = lastSegment(service.latestCreatedRevision, `${fullName}/revisions`);
  const taggedOrigin = taggedRevisionOrigin(origin, commitTag);
  const tagged = statuses.some(
    (entry) =>
      isObject(entry) &&
      entry.tag === commitTag &&
      entry.revision === serving &&
      entry.uri === taggedOrigin
  );
  // Conflicting grants must block even when the revision is still settling.
  const hasInvoker = invokerReady(policy, role, desired);
  const healthy =
    service.reconciling !== true &&
    sameGeneration(service) &&
    isObject(service.terminalCondition) &&
    service.terminalCondition.state === "CONDITION_SUCCEEDED" &&
    latestReady === revisionId &&
    latestCreated === revisionId &&
    revision.reconciling !== true &&
    sameGeneration(revision) &&
    readyCondition(revision.conditions) &&
    tagged;

  const value = {
    name: id,
    ready: healthy && hasInvoker,
    // Losing the invoker must never make this API ready for a normal
    // request. Shutdown verifies the still-healthy revision and checks
    // the complete empty policy separately at its pinned etag.
    ...(mode === "retiring" && role === "api" ? { closed: healthy && (policy.bindings ?? []).length === 0 } : {}),
    labels,
    service_uid: service.uid,
    service_generation: service.generation,
    service_create_time: service.createTime,
    commit_sha: bindings.commit,
    image_digest: digest,
    deployment_id: bindings.deployment,
    database_branch_id: bindings.neonBranch,
    branch_tag: bindings.branchTag,
    database_version: bindings.databaseVersion,
    database_endpoint: bindings.databaseEndpoint,
    ...(role === "tasks-worker" ? { callback_origin_digest: bindings.callbackOriginDigest } : {}),
  };
  if (mode !== "drained") return present(value);
  // A guarded delete pins the complete resources too, and checks the
  // spelling of their identity itself.
  return {
    value,
    healthy,
    service: structuredClone(service),
    revision: structuredClone(revision),
    policy: structuredClone(policy),
  };
};

/**
 * Reads the PR's three preview services and returns evidence per role, in the
 * shape `planPreviewEnvironment` validates. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request?: typeof fetch,
 * }} options
 * @returns {Promise<Record<string, import("../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs").Evidence>>}
 */
export const observePreviewServices = ({ desired, accessToken, request = fetch }) =>
  observeServices({ desired, accessToken, request }, "serving");

export const observeRetiringServices = (options) => observeServices(options, "retiring");

/**
 * One role's service under every check above, with what a guarded delete
 * pins: `value` as `present` would report it, `healthy` for a routed,
 * tagged, ready revision regardless of its invokers, and copies of the
 * service, its serving revision and its direct policy as Cloud Run returned
 * them. Throws `Unknown` with a fixed reason on any doubt and returns
 * `undefined` only for Google's own NOT_FOUND. The caller passes a
 * canonical `desired` and a validated role, token and transport.
 * @param {{ desired: object, role: string, accessToken: string, request: typeof fetch }} options
 */
export const observeDrainedService = async ({ desired, role, accessToken, request }) => {
  const observed = await observeService({ role, desired, accessToken, request }, "drained");
  return observed.state === "absent" ? undefined : observed;
};

const observeServices = async ({ desired, accessToken, request }, mode) => {
  const all = (reason) =>
    Object.fromEntries(previewServiceRoles.map((role) => [role, unknown(reason)]));
  const canonical = canonicalDesired(desired);
  if (!canonical || canonical.resources.project !== project) return all("desired-invalid");
  if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) {
    return all("credentials-invalid");
  }
  if (typeof request !== "function") return all("cloud-run-unreadable");
  const entries = await Promise.all(
    previewServiceRoles.map(async (role) => {
      try {
        return [
          role,
          await observeService({ role, desired: canonical, accessToken, request }, mode),
        ];
      } catch (error) {
        return [
          role,
          unknown(error instanceof Unknown ? error.reason : "cloud-run-unreadable"),
        ];
      }
    })
  );
  return Object.fromEntries(entries);
};
