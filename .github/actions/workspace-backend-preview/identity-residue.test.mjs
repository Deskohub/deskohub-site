import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { identityResidueLists, observeIdentityResidue } from "./identity-residue.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

const account = (email) => ({
  name: `projects/${project}/serviceAccounts/${email}`,
  email,
  projectId: project,
});
const canonicalAccounts = (desired) =>
  Object.values(desired.resources.service_accounts).map(account);
const secret = (id, parent = projectNumber) => ({ name: `projects/${parent}/secrets/${id}` });
const canonicalSecrets = (desired) =>
  ["database", "signing", "dotypos-client-id"].map((purpose) =>
    secret(`${desired.resources.secret_prefix}${purpose}`)
  );

const unrelatedAccounts = [
  account(`workspace-api-pilot@${project}.iam.gserviceaccount.com`),
  account(`${projectNumber}-compute@developer.gserviceaccount.com`),
];
const unrelatedSecrets = [secret("workspace-pilot-database"), secret("workspace-nightly-signing", project)];

const lists = {
  [identityResidueLists.accounts.url]: identityResidueLists.accounts,
  [identityResidueLists.secrets.url]: identityResidueLists.secrets,
};

/**
 * A sandbox that serves each fixed list in pages of `pageSize` items and
 * refuses any other path, field mask, method or credential.
 */
const sandbox = ({ accounts = [], secrets = [], pageSize = 2, override = {} } = {}) => {
  const items = { accounts, secrets };
  const calls = [];
  const request = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    const list = lists[`${url.origin}${url.pathname}`];
    if (
      !list ||
      (init.method ?? "GET") !== "GET" ||
      init.headers?.Authorization !== `Bearer ${accessToken}` ||
      url.searchParams.get("fields") !== `${list.collection}(${list.fields}),nextPageToken` ||
      url.searchParams.get("pageSize") !== "100"
    ) {
      return Response.json({ error: { code: 400 } }, { status: 400 });
    }
    if (override[list.collection]) return override[list.collection](url);
    const start = Number(url.searchParams.get("pageToken") ?? "0");
    const page = items[list.collection].slice(start, start + pageSize);
    const next = start + pageSize < items[list.collection].length ? String(start + pageSize) : undefined;
    return Response.json({
      ...(page.length ? { [list.collection]: page } : {}),
      ...(next ? { nextPageToken: next } : {}),
    });
  };
  return { calls, request };
};

const observe = (desired, world, extra = {}) =>
  observeIdentityResidue({ desired, accessToken, request: world.request, ...extra });

const pr = desiredFor(1);
const later = desiredFor(12);

describe("observeIdentityResidue", () => {
  test("reads only the fixed sandbox lists by metadata", async () => {
    const world = sandbox({ accounts: unrelatedAccounts, secrets: unrelatedSecrets });
    assert.deepEqual(await observe(pr, world), { accounts: "absent", secrets: "absent" });
    assert.ok(world.calls.length > 0);
    for (const { url } of world.calls) {
      assert.ok(lists[`${url.origin}${url.pathname}`]);
      assert.doesNotMatch(url.pathname, /versions|:access|getIamPolicy|keys/);
    }
  });

  test("states the exact list endpoints and minimal fields", () => {
    assert.deepEqual(identityResidueLists, {
      accounts: {
        url: `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts`,
        collection: "accounts",
        fields: "name,email,projectId",
      },
      secrets: {
        url: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets`,
        collection: "secrets",
        fields: "name",
      },
    });
  });

  test("finds the PR's canonical residue on any page", async () => {
    const world = sandbox({
      accounts: [...unrelatedAccounts, ...canonicalAccounts(pr)],
      secrets: [...unrelatedSecrets, ...canonicalSecrets(pr)],
      pageSize: 1,
    });
    assert.deepEqual(await observe(pr, world), { accounts: "present", secrets: "present" });
  });

  test("keeps concurrent PRs apart across the delimiter", async () => {
    const world = sandbox({
      accounts: [...unrelatedAccounts, ...canonicalAccounts(later), ...canonicalAccounts(desiredFor(2))],
      secrets: [...unrelatedSecrets, ...canonicalSecrets(later), ...canonicalSecrets(desiredFor(10))],
    });
    assert.deepEqual(await observe(pr, world), { accounts: "absent", secrets: "absent" });
    assert.deepEqual(await observe(later, world), { accounts: "present", secrets: "present" });
  });

  test("flags unexpected same-prefix resources", async () => {
    const prefix = pr.resources.secret_prefix;
    const world = sandbox({
      accounts: [...unrelatedAccounts, account(`${prefix}extra@${project}.iam.gserviceaccount.com`)],
      secrets: [...unrelatedSecrets, secret(`${prefix}unplanned`, project)],
    });
    assert.deepEqual(await observe(pr, world), { accounts: "present", secrets: "present" });
  });

  test("reports each collection on its own", async () => {
    const world = sandbox({
      accounts: canonicalAccounts(pr),
      secrets: unrelatedSecrets,
      override: { secrets: () => Response.json({ error: { code: 403 } }, { status: 403 }) },
    });
    assert.deepEqual(await observe(pr, world), { accounts: "present", secrets: "unknown" });
  });

  test("doubts malformed or foreign evidence even after a match", async () => {
    const own = canonicalAccounts(pr);
    const ownSecrets = canonicalSecrets(pr);
    const cases = {
      "missing email": { accounts: [...own, { name: own[0].name, projectId: project }] },
      "foreign project": { accounts: [...own, { ...unrelatedAccounts[0], projectId: "other-project" }] },
      "name not matching email": {
        accounts: [...own, { ...unrelatedAccounts[0], name: `projects/${project}/serviceAccounts/x@y.z` }],
      },
      "uppercase email": { accounts: [account(`WP-ABC@${project}.iam.gserviceaccount.com`)] },
      "duplicate account": { accounts: [...unrelatedAccounts, unrelatedAccounts[0]] },
      "non-object account": { accounts: [...own, "wp-account"] },
      "secret in another project": { secrets: [...ownSecrets, secret("other", "other-project")] },
      "secret with a version path": { secrets: [{ name: `${ownSecrets[0].name}/versions/1` }] },
      "duplicate secret": { secrets: [...unrelatedSecrets, secret("workspace-pilot-database", project)] },
      "secret without a name": { secrets: [{}] },
    };
    for (const [label, world] of Object.entries(cases)) {
      const result = await observe(pr, sandbox({ accounts: [], secrets: [], ...world }));
      const broken = world.accounts ? "accounts" : "secrets";
      assert.equal(result[broken], "unknown", label);
      assert.equal(result[broken === "accounts" ? "secrets" : "accounts"], "absent", label);
    }
  });

  test("doubts a malformed or failing listing", async () => {
    const responses = {
      "server error": () => Response.json({}, { status: 500 }),
      "not json": () => new Response("<html>", { status: 200 }),
      "collection not a list": () => Response.json({ accounts: { email: "x" } }),
      "redirect": () => Response.redirect("https://example.invalid/", 302),
      "transport throws": () => {
        throw new Error("network");
      },
    };
    for (const [label, respond] of Object.entries(responses)) {
      const world = sandbox({ secrets: unrelatedSecrets, override: { accounts: respond } });
      assert.deepEqual(await observe(pr, world), { accounts: "unknown", secrets: "absent" }, label);
    }
  });

  test("refuses a non-canonical desired environment, credential or transport", async () => {
    const world = sandbox({ accounts: unrelatedAccounts, secrets: unrelatedSecrets });
    const tampered = structuredClone(pr);
    tampered.resources.secret_prefix = "wp-";
    const both = { accounts: "unknown", secrets: "unknown" };
    assert.deepEqual(await observe(tampered, world), both);
    assert.deepEqual(await observe(undefined, world), both);
    assert.deepEqual(await observe(pr, world, { request: undefined }), both);
    assert.equal(world.calls.length, 0);
    assert.deepEqual(await observe(pr, world, { accessToken: "bad token\n" }), both);
  });

  test("never returns identifiers or provider text", async () => {
    const world = sandbox({
      accounts: canonicalAccounts(pr),
      override: {
        secrets: () => Response.json({ error: { code: 500, message: pr.resources.secret_prefix } }, { status: 500 }),
      },
    });
    const result = await observe(pr, world);
    assert.deepEqual(Object.keys(result), ["accounts", "secrets"]);
    assert.doesNotMatch(JSON.stringify(result), /wp-|projects\//);
  });
});
