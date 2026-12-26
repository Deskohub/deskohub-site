import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { crc32c } from "@deskohub/workspace-cloud-run/crc32c";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import {
  previewDeploymentSecret,
  previewEnvironmentState,
  previewRecordStack,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  decodePreviewEnvironmentBinding,
  encodePreviewEnvironmentBinding,
} from "@deskohub/workspace-cloud-run/preview-environment-binding";
import { deploymentBindingKey } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-journal.mjs";
import {
  accessToken as journalLedgerToken,
  timedRecordWorld,
} from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { previewStackPrefix } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { jsonResponse, versionMetadata } from "./preview-deployment-version.test-utils.ts";

const denied = () =>
  Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 });
const missing = () => Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
const invalid = () =>
  Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
const exists = () =>
  Response.json({ error: { code: 409, status: "ALREADY_EXISTS" } }, { status: 409 });
const aborted = () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 });
const unready = () =>
  Response.json({ error: { code: 400, status: "FAILED_PRECONDITION" } }, { status: 400 });
const accessor = "roles/secretmanager.secretAccessor";
const bucketPath = `/storage/v1/b/${encodeURIComponent(previewEnvironmentState.bucket)}`;
const selectedKey = (url) =>
  url.searchParams.get("prefix") ??
  url.searchParams.get("name") ??
  decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
const secretPath = /^projects\/([^/]+)\/secrets(?:\/([^/:]+))?(.*)$/;
const sameBytes = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);

// State the record extensions of one sandbox share across PRs and
// deployments: the binding journal, every addVersion's bytes, each
// record-stack row generation the synthetic bucket has held and every
// record's viewer and retirement tokens, which no other record accepts.
const records = new WeakMap();
export const runtimeRecordSandboxMeta = record => records.get(record);

const shared = new WeakMap();
const sharedOf = (sandbox) => {
  if (!shared.has(sandbox.storage))
    shared.set(sandbox.storage, {
      journal: timedRecordWorld(),
      bytes: new Map(),
      history: new Map(),
      tokens: new Set(),
    });
  return shared.get(sandbox.storage);
};
const accessorBinding = (policy) => {
  const bindings = policy?.bindings ?? [];
  if (bindings.length === 0) return new Set();
  const [binding] = bindings;
  if (
    bindings.length !== 1 ||
    Object.keys(binding).sort().join() !== "members,role" ||
    binding.role !== accessor ||
    !Array.isArray(binding.members) ||
    new Set(binding.members).size !== binding.members.length
  )
    return;
  return new Set(binding.members);
};
const sameMembers = (a, b) => a.size === b.size && [...a].every((member) => b.has(member));
const bodyText = (body) =>
  typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body);

const grants = (entry, member) =>
  Array.isArray(entry?.accessPolicy?.bindings) &&
  entry.accessPolicy.bindings.some(
    (binding) => binding.role === accessor && !binding.condition && binding.members?.includes(member)
  );

/**
 * Extend a first preview's synthetic sandbox, `initialServiceSandbox()` or
 * `foundationProvider()`, with one Vercel deployment's runtime record. The
 * record installer, the record stack's Alchemy transport and the runtime
 * share the sandbox's secrets, bucket and record stack. The only bytes the
 * runtime reads are those of the one accepted addVersion POST, and only
 * while the secret's live policy grants the reader. Requests that carry
 * none of this deployment's credentials and touch neither its record stack
 * nor its versions reach `run.options.request` unchanged.
 *
 * For a later read-only verification and retirement the record also has
 * `viewerToken`, which only GETs this PR and head's binding journal, and
 * `retirementAccess`, three redacted tokens of their own: `stateAccessToken`
 * reads the record stack and rewrites or deletes only this deployment's
 * rows and the stack's lease; `grantAccessToken` reads this secret's policy
 * and writes it only one step down, from the runtimes and the principal to
 * the runtimes or from the runtimes to none, at its current etag; and
 * `deleteAccessToken` reads this record's stack rows and secret metadata and
 * sends the one DELETE of the ungranted container at its etag, accepted
 * only while the secret's row reads `deleting` under an unexpired lease.
 * The deletion takes the stored bytes and every reader with it. Another
 * record's viewer or retirement token is refused here, never passed on.
 */
export const runtimeRecordSandbox = (sandbox, run, deploymentId) => {
  assert.ok(sandbox?.storage && sandbox.sandbox?.secrets instanceof Map, "a synthetic foundation sandbox");
  const { desired } = run;
  const original = run.options.request;
  const sandboxAccessToken = run.options.sandboxAccessToken;
  assert.equal(typeof original, "function");
  const prNumber = Number(desired.resources.pr_number);
  const environmentId = desired.environment_id;
  const identity = previewDeploymentSecret(environmentId, deploymentId);
  assert.equal(previewDeploymentRecordName(prNumber, deploymentId), identity.version);
  const stackPrefix = previewStackPrefix(previewRecordStack, environmentId);
  const runtimeSecrets = `${environmentId}-runtime-`;
  const journalKeys = ["intent", "confirmed"].map((phase) =>
    deploymentBindingKey(environmentId, desired.version.head_sha, phase)
  );
  const state = sharedOf(sandbox);
  const { secrets } = sandbox.sandbox;

  const token = (role) => `synthetic-record-${role}-${prNumber}-${deploymentId}`;
  const credentials = Object.freeze({
    stateAccessToken: Redacted.make(token("state")),
    containerAccessToken: Redacted.make(token("container")),
    grantAccessToken: Redacted.make(token("grant")),
    versionAccessToken: token("version"),
    bindingJournalToken: token("journal"),
  });
  const viewerToken = token("viewer");
  const retirementAccess = Object.freeze({
    stateAccessToken: Redacted.make(token("retire-state")),
    grantAccessToken: Redacted.make(token("retire-grant")),
    deleteAccessToken: Redacted.make(token("retire-delete")),
  });
  const roles = new Map([
    [token("state"), "state"],
    [token("container"), "container"],
    [token("grant"), "grant"],
    [token("version"), "version"],
    [token("journal"), "journal"],
    [viewerToken, "viewer"],
    [token("retire-state"), "retire-state"],
    [token("retire-grant"), "retire-grant"],
    [token("retire-delete"), "retire-delete"],
  ]);
  assert.ok(!roles.has(sandboxAccessToken), "credentials distinct from the sandbox reader");
  for (const role of ["viewer", "retire-state", "retire-grant", "retire-delete"]) state.tokens.add(token(role));

  // Metadata only: never a body, query, header or token.
  const calls = [];
  const rejected = [];

  const remember = () => {
    for (const [key, { text, generation }] of sandbox.storage.objects) {
      if (!key.startsWith(previewRecordStack + "/")) continue;
      if (!state.history.has(key)) state.history.set(key, new Map());
      state.history.get(key).set(generation, text);
    }
  };
  const storage = async (url, method, input, init) => {
    const generation = url.searchParams.get("generation");
    const key = selectedKey(url);
    const current = sandbox.storage.objects.get(key)?.generation;
    const historical =
      method === "GET" && generation && current !== generation ? state.history.get(key)?.get(generation) : undefined;
    if (historical !== undefined)
      return new Response(historical, { status: 200, headers: { "x-goog-generation": generation } });
    try {
      return await sandbox.storage.request(input, init);
    } finally {
      remember();
    }
  };

  const journal = (url, init) => {
    const headers = Object.fromEntries(new Headers(init.headers));
    delete headers.authorization;
    headers.Authorization = "Bearer " + journalLedgerToken;
    return state.journal.request(url.href, { ...init, headers });
  };

  const storedVersion = (name) => secrets.get(name.split("/versions/")[0])?.versions?.versions?.find(
    (version) => version.name === name
  );

  const addVersion = (init) => {
    const entry = secrets.get(identity.name);
    if (!entry) return missing();
    if (state.bytes.has(identity.version) || entry.versions?.versions?.length) return exists();
    let bytes;
    try {
      const text = typeof init.body === "string" ? init.body : new TextDecoder("utf-8", { fatal: true }).decode(init.body);
      const body = JSON.parse(text);
      const { payload } = body;
      if (Object.keys(body).join() !== "payload" || Object.keys(payload).sort().join() !== "data,dataCrc32c") return invalid();
      bytes = new Uint8Array(Buffer.from(payload.data, "base64"));
      if (Buffer.from(bytes).toString("base64") !== payload.data || payload.dataCrc32c !== String(crc32c(bytes)))
        return invalid();
    } catch {
      return invalid();
    }
    const binding = decodePreviewEnvironmentBinding(bytes);
    const canonical = binding && encodePreviewEnvironmentBinding(binding);
    if (
      !canonical ||
      !sameBytes(canonical, bytes) ||
      binding.expected.prNumber !== prNumber ||
      binding.expected.deploymentId !== deploymentId ||
      binding.deployment.id !== deploymentId ||
      binding.expected.commitSha !== desired.version.head_sha
    ) {
      bytes.fill(0);
      return invalid();
    }
    state.bytes.set(identity.version, bytes);
    const created = versionMetadata(identity.version, { createTime: new Date().toISOString() });
    entry.versions = { versions: [created], totalSize: 1 };
    return jsonResponse(structuredClone(created));
  };

  const rowKeys = new Set(Object.values(identity.logicalIds).map((id) => `${stackPrefix}${id}.json`));
  const leaseKey = `${stackPrefix}__lease__.json`;
  const objectJson = (key) => {
    const text = sandbox.storage.objects.get(key)?.text;
    try {
      return text === undefined ? undefined : JSON.parse(text);
    } catch {
      return;
    }
  };

  // This deployment's rows and the stack's lease, read anywhere in the
  // stack; a row is rewritten or deleted, never created.
  const retireState = (url, method, input, init) => {
    const key = selectedKey(url);
    if (!key.startsWith(stackPrefix)) return;
    if (method === "GET") return storage(url, method, input, init);
    const created = url.searchParams.get("ifGenerationMatch") === "0";
    if (key === leaseKey || (rowKeys.has(key) && !created)) return storage(url, method, input, init);
  };

  // One step down at the current etag: the principal, or both runtimes.
  const reduceGrant = (init) => {
    const current = secrets.get(identity.name)?.accessPolicy;
    const held = accessorBinding(current);
    let next;
    try {
      const body = JSON.parse(bodyText(init.body));
      if (Object.keys(body).join() !== "policy") return;
      const { policy } = body;
      const keys = Object.keys(policy);
      if (!keys.every((key) => ["etag", "bindings", "version"].includes(key))) return;
      if (policy.etag !== current?.etag || (policy.version ?? current.version) !== current.version) return;
      next = accessorBinding(policy);
    } catch {
      return;
    }
    if (!held || !next) return;
    const runtimes = new Set(
      ["api", "worker"].map((role) => `serviceAccount:${desired.resources.service_accounts[role]}`)
    );
    const steps = [
      [new Set([...runtimes, identity.principal]), runtimes],
      [runtimes, new Set()],
    ];
    return steps.some(([from, to]) => sameMembers(held, from) && sameMembers(next, to));
  };

  let removed = false;
  let loseReply = false;
  // The single DELETE of this ungranted container at its etag, while its
  // row reads `deleting` under an unexpired lease.
  const removeContainer = (url) => {
    if ([...url.searchParams.keys()].join() !== "etag") return;
    const entry = secrets.get(identity.name);
    if (removed || !entry) return missing();
    if (url.searchParams.get("etag") !== entry.secret.live.etag) return aborted();
    const marker = objectJson(`${stackPrefix}${identity.logicalIds.secret}.json`);
    const lease = objectJson(leaseKey);
    if (
      (entry.accessPolicy?.bindings?.length ?? 0) !== 0 ||
      marker?.status !== "deleting" ||
      !(lease?.expiresAt > Date.now())
    )
      return unready();
    removed = true;
    secrets.delete(identity.name);
    const named = `projects/${previewSandboxProject}/secrets/${identity.secretId}`;
    for (const name of [identity.name, named]) sandbox.resources?.delete(name);
    state.bytes.get(identity.version)?.fill(0);
    state.bytes.delete(identity.version);
    if (loseReply) {
      loseReply = false;
      throw new TypeError("fetch failed");
    }
    return jsonResponse({});
  };

  // A request carrying this deployment's credential is answered here or
  // refused. Return undefined to leave it to the original transport.
  const route = async (url, method, role, input, init) => {
    const { hostname } = url;
    if (hostname === "storage.googleapis.com") {
      const key = selectedKey(url);
      if (role === "retire-state") return retireState(url, method, input, init);
      if (role === "retire-delete")
        return method === "GET" && key.startsWith(stackPrefix) ? storage(url, method, input, init) : undefined;
      // The journal's bucket, to place it in the sandbox, and its own keys.
      if (role === "viewer")
        return method === "GET" && (journalKeys.includes(key) || url.pathname === bucketPath)
          ? journal(url, init)
          : undefined;
      if (key.startsWith(stackPrefix) && (role === "state" || (role === "sandbox" && method === "GET")))
        return storage(url, method, input, init);
      if (
        role === "journal" &&
        (journalKeys.includes(key) || (url.pathname === bucketPath && method === "GET"))
      )
        return journal(url, init);
      return;
    }
    if (hostname !== "secretmanager.googleapis.com") return;
    const match = secretPath.exec(decodeURIComponent(url.pathname).replace(/^\/v1\//, ""));
    if (!match) return;
    const [, project, secretId, rest] = match;
    if (project !== previewSandboxProject && project !== previewSandboxProjectNumber) return;
    const own = secretId === identity.secretId;
    const ours = own || (secretId?.startsWith(runtimeSecrets) ?? false);
    const numbered = `projects/${previewSandboxProjectNumber}/secrets/${secretId}`;
    // Only its delete access removes this container, and nothing else.
    if (method === "DELETE" && rest === "" && (own || role === "retire-delete"))
      return role === "retire-delete" && own ? removeContainer(url) : denied();
    if (role === "retire-grant") {
      if (!own || url.search !== "" && rest !== ":getIamPolicy") return;
      if (rest === ":getIamPolicy" && method === "GET") return original(input, init);
      if (rest === ":setIamPolicy" && method === "POST" && reduceGrant(init) === true) return original(input, init);
      return;
    }
    if (role === "retire-delete") {
      if (!own || method !== "GET") return;
      if (/^\/versions\/[1-9][0-9]*$/.test(rest) && !url.search) {
        const found = storedVersion(numbered + rest);
        return found ? jsonResponse(structuredClone(found)) : missing();
      }
      if ((rest === "" && !url.search) || rest === "/versions" || rest === ":getIamPolicy")
        return original(input, init);
      return;
    }
    if (role === "version")
      return own && project === previewSandboxProjectNumber && rest === ":addVersion" && method === "POST" && !url.search
        ? addVersion(init)
        : undefined;
    if (role === "sandbox" && ours && method === "GET" && /^\/versions\/[1-9][0-9]*$/.test(rest)) {
      const found = storedVersion(numbered + rest);
      return found ? jsonResponse(structuredClone(found)) : missing();
    }
    if (role === "container") {
      if (secretId === undefined)
        return method === "POST" && rest === "" && url.searchParams.get("secretId") === identity.secretId
          ? original(input, init)
          : undefined;
      if (!ours || /IamPolicy|:addVersion|:access|\/versions/.test(rest)) return;
      return method === "GET" || own ? original(input, init) : undefined;
    }
    if (role === "grant") {
      if (ours && rest === ":getIamPolicy") return original(input, init);
      if (own && rest === ":setIamPolicy" && method === "POST") return original(input, init);
    }
  };

  const request = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization") ?? "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined;
    const role =
      roles.get(bearer) ??
      (bearer === sandboxAccessToken ? "sandbox" : state.tokens.has(bearer) ? "foreign" : undefined);
    calls.push({ role: role ?? "other", method, host: url.hostname, path: url.pathname });
    const answer = await route(url, method, role, input, init);
    if (answer) return answer;
    if (role && role !== "sandbox") {
      rejected.push({ role, method, host: url.hostname, path: url.pathname });
      return denied();
    }
    return original(input, init);
  };

  const stored = () => state.bytes.get(identity.version);
  const missingHandoff = () => {
    throw new Error("Missing controller handoff");
  };
  const runtimeRead = (serviceAccount) => (versionName) => {
    const bytes = stored();
    const member = `serviceAccount:${serviceAccount}`;
    if (versionName !== identity.version || !bytes || !grants(secrets.get(identity.name), member)) return;
    return bytes.slice();
  };
  // Mirrors `runtimeDelivery`, but every read goes through the live policy.
  const runtime = Object.freeze({
    api: runtimeRead(desired.resources.service_accounts.api),
    worker: runtimeRead(desired.resources.service_accounts.worker),
    frontend() {
      const bytes = stored();
      if (!bytes || !grants(secrets.get(identity.name), identity.principal)) return missingHandoff();
      return bytes.slice();
    },
    /** The provider's stored record, ungated, for assertions only. */
    get record() {
      return stored()?.slice() ?? missingHandoff();
    },
  });

  const record = {
    request,
    credentials,
    viewerToken,
    retirementAccess,
    /** The next accepted DELETE removes the container, then loses its reply. */
    loseNextDeleteReply: () => {
      loseReply = true;
    },
    runtime,
    deploymentId,
    identity,
    stackPrefix,
    journal: state.journal,
    calls,
    rejected,
    secret: () => {
      const entry = secrets.get(identity.name);
      return entry && structuredClone(entry);
    },
    version: () => {
      const found = storedVersion(identity.version);
      return found && structuredClone(found);
    },
    history: (key) => new Map(state.history.get(key)),
  };
  records.set(record, { sandbox });
  return record;
};
