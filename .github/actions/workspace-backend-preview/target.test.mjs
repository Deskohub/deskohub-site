import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { targetFromE2EEnvironment } from "./e2e-target.mjs";
import { backendGenerationRequired } from "./paths.mjs";
import {
  canonicalRef,
  classifyPullRequestTarget,
  dispatchTarget,
  pooledNeonUrl,
  pullRequestTarget,
  readProtectedPreviewSource,
  stageNeonConnection,
  verifyApproval,
  verifyVercel,
} from "./target.mjs";

const sha = "b".repeat(40);
const ref = "feat/backend-pilot";
const deploymentId = "dpl_example";
const repository = { id: 1015951989, owner: { id: 361691508 } };
const projectId = "prj_7FliQBcbBiBwGaO2JLrigicnXCRd";
const teamId = "team_MgMQ4MEWijWnYa1R48C2JU5e";
const env = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "Deskohub/deskohub-site",
  GITHUB_REPOSITORY_ID: String(repository.id),
  GITHUB_REPOSITORY_OWNER_ID: String(repository.owner.id),
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_WORKFLOW_REF:
    "Deskohub/deskohub-site/.github/workflows/workspace-backend-preview.yml@refs/heads/main",
  GITHUB_WORKFLOW_SHA: "a".repeat(40),
  GITHUB_SHA: "a".repeat(40),
  GITHUB_RUN_ID: "89",
  GITHUB_RUN_ATTEMPT: "1",
  PREVIEW_OPERATION: "deploy",
  PR_NUMBER: "45",
  PILOT_PR_NUMBER: "45",
  GIT_SHA: sha,
  VERCEL_DEPLOYMENT_ID: deploymentId,
  GH_TOKEN: "stub-github-token",
  VERCEL_CLIENT_ID: "stub-client-id",
  VERCEL_CLIENT_SECRET: "stub-client-secret",
  VERCEL_INSTALLATION_ID: "stub-installation+id",
};

const target = dispatchTarget(env);
const pr = {
  number: 45,
  state: "open",
  draft: false,
  user: { type: "User", login: "developer" },
  base: { repo: repository, ref: "main", sha: "a".repeat(40) },
  head: { repo: repository, ref, sha },
  changed_files: 1,
};

function gitHub({
  record = pr,
  files = [
    [{ filename: "packages/workspace-rpc/package.json", status: "modified" }],
  ],
  branchSha = sha,
} = {}) {
  return async (input) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.github.com");
    switch (url.pathname) {
      case "/repos/Deskohub/deskohub-site/pulls/45":
        return Response.json(record);
      case "/repos/Deskohub/deskohub-site/pulls/45/files":
        return Response.json(files[Number(url.searchParams.get("page")) - 1]);
      case "/repos/Deskohub/deskohub-site/git/ref/heads/feat/backend-pilot":
        return Response.json({
          ref: `refs/heads/${ref}`,
          object: { type: "commit", sha: branchSha },
        });
      default:
        assert.fail("Unexpected GitHub lookup");
    }
  };
}

test("requires a protected main dispatch by the fixed repository for the configured PR", () => {
  assert.equal(target.sha, sha);
  for (const change of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REPOSITORY_OWNER_ID: "123" },
    { GITHUB_REPOSITORY_ID: "123" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REF: "refs/heads/feat/wrong" },
    { GITHUB_WORKFLOW_REF: `${env.GITHUB_WORKFLOW_REF}-wrong` },
    { GITHUB_WORKFLOW_SHA: sha },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GIT_SHA: sha.slice(0, 12) },
    { PILOT_PR_NUMBER: "" },
    { PR_NUMBER: "46" },
    { VERCEL_DEPLOYMENT_ID: "https://other.example" },
  ]) {
    assert.throws(() => dispatchTarget({ ...env, ...change }));
  }
});

test("includes provider packages and root build inputs in the shared classifier", () => {
  assert.equal(
    backendGenerationRequired(["apps/deskohub-workspace/app/page.tsx"]),
    false,
  );
  for (const path of [
    "apps/deskohub-workspace-api/Dockerfile",
    "apps/deskohub-workspace/package.json",
    "packages/dotypos/src/client.ts",
    "packages/new/package.json",
    "bun.lock",
    "package.json",
    "turbo.json",
    ".dockerignore",
    "patches/name.patch",
  ])
    assert.equal(backendGenerationRequired([path]), true);
  for (const paths of [
    [],
    [""],
    ["/packages/file"],
    ["apps/deskohub-workspace/../file"],
    ["apps\\file"],
  ]) {
    assert.throws(
      () => backendGenerationRequired(paths),
      /canonical changed paths/,
    );
  }
});

test("serializes every pilot operation without replacing a pending cleanup or saving a cache", () => {
  const yaml = readFileSync(
    new URL("../../workflows/workspace-backend-preview.yml", import.meta.url),
    "utf8",
  );
  assert.match(yaml, /^cache-mode: read$/m);
  assert.match(
    yaml,
    /^concurrency:\n {2}group: workspace-backend-preview\n {2}cancel-in-progress: false\n {2}queue: max\n/m,
  );
  assert.match(
    yaml,
    /if: always\(\) && steps\.lease\.outcome != '' && steps\.lease\.outcome != 'skipped'/,
  );
});

test("requires recorded approval by an individual configured for the exact environment", async () => {
  const approvalEnvironment = { id: 9, name: "workspace-backend-preview" };
  const reviewer = { type: "User", id: 7 };
  const rules = [
    { type: "required_reviewers", reviewers: [{ type: "User", reviewer }] },
  ];
  const approval = {
    state: "approved",
    user: reviewer,
    environments: [approvalEnvironment],
  };
  const request =
    ({ protection_rules = rules, reviews = [approval] } = {}) =>
    async (input) => {
      const path = new URL(input).pathname;
      if (path.endsWith("/environments/workspace-backend-preview")) {
        return Response.json({ ...approvalEnvironment, protection_rules });
      }
      assert.ok(path.endsWith("/actions/runs/89/approvals"));
      return Response.json(reviews);
    };
  await verifyApproval(env, request());
  const comment = "workspace-preview-v1 sha256:" + "a".repeat(64);
  const exact = { ...approval, comment };
  assert.deepEqual(await verifyApproval(env, request({ reviews: [exact] })),
    { reviewerId: reviewer.id, environmentId: approvalEnvironment.id, comment });
  // Ordinary pilot approvals remain valid without providing a proposal proof.
  for (const reviews of [[{ ...approval, comment: "Looks good" }], [approval, exact]]) {
    assert.equal(await verifyApproval(env, request({ reviews })), undefined);
  }
  await assert.rejects(
    verifyApproval({ ...env, GITHUB_RUN_ATTEMPT: "2" }, request()),
    /fresh workflow dispatch/,
  );
  for (const change of [
    { protection_rules: [] },
    { reviews: [] },
    { reviews: [{ ...approval, state: "rejected" }] },
    {
      protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: {} }] }],
      reviews: [{ ...approval, user: { type: "User" } }],
    },
    { reviews: [{ ...approval, user: { ...reviewer, id: 8 } }] },
    {
      reviews: [
        { ...approval, environments: [{ ...approvalEnvironment, id: 10 }] },
      ],
    },
  ])
    await assert.rejects(
      verifyApproval(env, request(change)),
      /recorded approval/,
    );
});

test("requires a complete path list and counts both sides of renames", async () => {
  assert.equal(await pullRequestTarget(target, env, gitHub(), true), ref);
  const frontendFile = "apps/deskohub-workspace/new.ts";
  await assert.rejects(
    pullRequestTarget(
      target,
      env,
      gitHub({
        files: [[{ filename: frontendFile, status: "modified" }]],
      }),
      true,
    ),
    /no backend changes/,
  );
  assert.equal(
    await pullRequestTarget(
      target,
      env,
      gitHub({
        files: [
          [
            {
              filename: frontendFile,
              status: "renamed",
              previous_filename: "packages/workspace-backend/old.ts",
            },
          ],
        ],
      }),
      true,
    ),
    ref,
  );
  await assert.rejects(
    pullRequestTarget(
      target,
      env,
      gitHub({
        record: { ...pr, changed_files: 2 },
      }),
      true,
    ),
    /incomplete/,
  );
  const frontendPage = Array.from({ length: 100 }, (_, index) => ({
    filename: `${frontendFile}-${index}`,
  }));
  assert.equal(
    await pullRequestTarget(
      target,
      env,
      gitHub({
        record: { ...pr, changed_files: 101 },
        files: [frontendPage, [{ filename: "bun.lock", status: "modified" }]],
      }),
      true,
    ),
    ref,
  );
});

test("classifies an eligible frontend-only preview without admitting a backend build", async () => {
  const frontend = gitHub({ files: [[{ filename: "apps/deskohub-workspace/new.ts", status: "modified" }]] });
  assert.deepEqual(await classifyPullRequestTarget(target, env, frontend), { headRef: ref, backendRequired: false });
  assert.deepEqual(await classifyPullRequestTarget(target, env, gitHub()), { headRef: ref, backendRequired: true });
});

test("rejects stale, fork, draft and bot heads for deploy", async () => {
  for (const change of [
    { head: { ...pr.head, sha: "c".repeat(40) } },
    { head: { ...pr.head, repo: { ...repository, id: 1 } } },
    { base: { ...pr.base, ref: "release" } },
    { head: { ...pr.head, ref: "HEAD" } },
    { head: { ...pr.head, ref: "e2e/nightly" } },
    { draft: true },
    { state: "closed" },
    { user: { login: "bot[bot]", type: "Bot" } },
  ]) {
    await assert.rejects(
      pullRequestTarget(target, env, gitHub({ record: { ...pr, ...change } })),
    );
  }
  await assert.rejects(
    pullRequestTarget(target, env, gitHub({ branchSha: "c".repeat(40) })),
    /branch no longer/,
  );
  await assert.rejects(
    pullRequestTarget(target, { ...env, GIT_REF: "other" }, gitHub()),
    /eligible internal/,
  );
});

test("canonicalRef accepts valid branch syntax and rejects invalid, reserved, or non-string refs", () => {
  for (const valid of ["feat/backend-pilot", "release/v1.2_3-rc.1", "a".repeat(200)]) {
    assert.equal(canonicalRef(valid), true);
    assert.equal(canonicalRef(valid), true);
  }
  for (const invalid of [
    "",
    "a".repeat(201),
    "main",
    "HEAD",
    "e2e/nightly",
    "MERGE_HEAD",
    "refs/heads/feat",
    "feat/bad..ref",
    "feat.lock",
    "feat//double",
    "feat/$(touch-pwned)",
    "feat/@{0}",
    "feat/bad\0ref",
    new String("feat/backend-pilot"),
    null,
    undefined,
  ]) {
    assert.equal(canonicalRef(invalid), false);
  }
});

test("cleanup requires the closed current PR head and allows the branch to have been deleted", async () => {
  const cleanup = dispatchTarget({
    ...env,
    PREVIEW_OPERATION: "cleanup",
    VERCEL_DEPLOYMENT_ID: "",
  });
  const request = async (input) => {
    assert.ok(new URL(input).pathname.endsWith("/pulls/45"));
    return Response.json({ ...pr, state: "closed", draft: true });
  };
  assert.equal(await pullRequestTarget(cleanup, env, request), ref);
  await assert.rejects(pullRequestTarget(cleanup, env, gitHub()));
  await assert.rejects(
    pullRequestTarget({ ...cleanup, sha: "c".repeat(40) }, env, request),
  );
});

const host = "workspace-example.vercel.app";
const deployment = {
  id: deploymentId,
  projectId,
  ownerId: teamId,
  target: null,
  public: false,
  readyState: "READY",
  url: host,
  gitSource: { type: "github", repoId: repository.id, ref, sha },
};
const project = {
  id: projectId,
  accountId: teamId,
  ssoProtection: { deploymentType: "preview" },
};
const deploymentEnvironment = "Preview – deskohub-workspace-site";

const mintedToken = "stub-minted-token";

function vercel({
  record = deployment,
  settings = project,
  registered = true,
  alias,
  paginate = false,
  incomplete = false,
  newerState,
} = {}) {
  return async (input, options) => {
    const url = new URL(input);
    if (url.origin === "https://api.vercel.com") {
      if (url.pathname === "/v2/oauth/access_token") {
        assert.equal(url.search, "");
        assert.equal(options.method, "POST");
        assert.equal(options.redirect, "error");
        assert.ok(options.signal instanceof AbortSignal);
        assert.equal(
          options.headers.Authorization,
          `Basic ${Buffer.from(`${env.VERCEL_CLIENT_ID}:${env.VERCEL_CLIENT_SECRET}`).toString("base64")}`,
        );
        assert.equal(options.headers["Content-Type"], "application/x-www-form-urlencoded");
        assert.ok(options.body instanceof URLSearchParams);
        assert.deepEqual([...options.body], [
          ["grant_type", "client_credentials"],
          ["installation_id", env.VERCEL_INSTALLATION_ID],
        ]);
        return Response.json({ access_token: mintedToken, token_type: "bEaReR", expires_in: 3600 });
      }
      assert.equal(url.searchParams.get("teamId"), teamId);
      assert.equal(options.headers.Authorization, `Bearer ${mintedToken}`);
      if (url.pathname === `/v13/deployments/${deploymentId}` || url.pathname === `/v13/deployments/${host}`) {
        assert.equal(url.searchParams.get("withGitRepoInfo"), "true");
        return Response.json(record);
      }
      if (url.pathname === `/v4/aliases/${host}`) {
        return alias
          ? Response.json(alias)
          : new Response(null, { status: 404 });
      }
      assert.equal(url.pathname, `/v9/projects/${projectId}`);
      return Response.json(settings);
    }
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(options.headers.Authorization, `Bearer ${env.GH_TOKEN}`);
    assert.equal(url.searchParams.get("per_page"), "100");
    if (paginate && url.searchParams.get("page") === "1") {
      return Response.json(
        Array.from({ length: incomplete ? 99 : 100 }, (_, id) => ({ id })),
        {
          headers: {
            link: '<https://api.github.com/repositories/1015951989/fixed?page=2>; rel="next"',
          },
        },
      );
    }
    assert.equal(url.searchParams.get("page"), paginate ? "2" : "1");
    if (url.pathname.endsWith("/deployments")) {
      assert.equal(url.searchParams.get("sha"), sha);
      return Response.json([
        {
          id: 67,
          creator: { login: "vercel[bot]" },
          sha,
          environment: deploymentEnvironment,
        },
      ]);
    }
    assert.ok(url.pathname.endsWith("/deployments/67/statuses"));
    const status = {
      id: 89,
      created_at: "2026-11-27T00:00:00Z",
      creator: { login: "vercel[bot]" },
      state: "success",
      environment_url: registered
        ? `https://${host}`
        : "https://other.vercel.app",
    };
    return Response.json(
      newerState
        ? [status, { ...status, id: 90, state: newerState }]
        : [status],
    );
  };
}

test("mints one token per verification and uses it across Vercel metadata calls", async () => {
  const paths = [];
  const stub = vercel();
  const request = (url, options) => {
    if (url.origin === "https://api.vercel.com") paths.push(url.pathname);
    return stub(url, options);
  };
  for (let invocation = 0; invocation < 2; invocation++) {
    await verifyVercel(target, { ...env, GIT_REF: ref }, request);
    assert.deepEqual(paths, [
      "/v2/oauth/access_token",
      `/v13/deployments/${deploymentId}`,
      `/v9/projects/${projectId}`,
      `/v4/aliases/${host}`,
    ]);
    paths.length = 0;
  }
});

test("requires every integration credential even with a static token present", async () => {
  const request = () => assert.fail("Credentials must be checked before any request");
  for (const key of ["VERCEL_CLIENT_ID", "VERCEL_CLIENT_SECRET", "VERCEL_INSTALLATION_ID"]) {
    for (const value of [undefined, "   "]) {
      await assert.rejects(
        verifyVercel(target, { ...env, [key]: value, VERCEL_TOKEN: "stub-static-token" }, request),
        { message: "Preview metadata credentials are missing." },
      );
    }
  }
  await assert.rejects(
    verifyVercel(target, { GH_TOKEN: env.GH_TOKEN, VERCEL_TOKEN: "stub-static-token" }, request),
    { message: "Preview metadata credentials are missing." },
  );
});

test("rejects OAuth failures without exposing credentials or response contents", async () => {
  const privateBody = `${env.VERCEL_CLIENT_SECRET} ${mintedToken}`;
  for (const [respond, message] of [
    [() => new Response(privateBody, { status: 401 }), "Vercel OAuth token request was rejected."],
    [() => new Response(privateBody), "Vercel OAuth token response was not valid JSON."],
    [() => Response.json({ token_type: "Bearer" }), "Vercel OAuth token response did not contain a Bearer token."],
    [() => Response.json({ token_type: "Bearer", access_token: " " }), "Vercel OAuth token response did not contain a Bearer token."],
    [() => Response.json({ token_type: "Basic", access_token: mintedToken }), "Vercel OAuth token response did not contain a Bearer token."],
    [() => { throw new Error(privateBody); }, "Vercel OAuth token request failed."],
  ]) {
    const calls = [];
    await assert.rejects(verifyVercel(target, env, (url) => {
      calls.push(url.pathname);
      return respond();
    }), (error) => {
      assert.equal(error.message, message);
      assert.ok(!error.message.includes(env.VERCEL_CLIENT_SECRET));
      assert.ok(!error.message.includes(mintedToken));
      return true;
    });
    assert.deepEqual(calls, ["/v2/oauth/access_token"]);
  }
});

test("matches the exact READY, protected Vercel Git preview by ID, project, repo, ref and SHA", async () => {
  const previewEnv = { ...env, GIT_REF: ref };
  await verifyVercel(target, previewEnv, vercel());
  for (const change of [
    { id: "dpl_other" },
    { projectId: "prj_other" },
    { ownerId: "team_other" },
    { target: "production" },
    { public: true },
    { readyState: "BUILDING" },
    { gitSource: { ...deployment.gitSource, repoId: 1 } },
    { gitSource: { ...deployment.gitSource, ref: "other" } },
    { gitSource: { ...deployment.gitSource, sha: "c".repeat(40) } },
    { url: "workspace-git-branch.vercel.app" },
  ])
    await assert.rejects(
      verifyVercel(
        target,
        previewEnv,
        vercel({ record: { ...deployment, ...change } }),
      ),
    );
  await assert.rejects(
    verifyVercel(
      target,
      previewEnv,
      vercel({ settings: { ...project, ssoProtection: null } }),
    ),
    /Authentication/,
  );
  await assert.rejects(
    verifyVercel(
      target,
      previewEnv,
      vercel({
        alias: {
          alias: host,
          deploymentId,
          protectionBypass: { stub: { scope: "alias-protection-override" } },
        },
      }),
    ),
    /protection exception/,
  );
  await assert.rejects(
    verifyVercel(target, previewEnv, vercel({ registered: false })),
    /deployment record/,
  );
});

test("looks up the E2E origin and confirms its exact deployment ID", async () => {
  assert.throws(() => targetFromE2EEnvironment({ TARGET_SHA: sha }), /validated pilot PR/);
  const originTarget = { ...targetFromE2EEnvironment({ TARGET_SHA: sha, PR_NUMBER: "45" }), expectedOrigin: `https://${host}` };
  const environment = { ...env, GIT_REF: ref };
  assert.deepEqual(await verifyVercel(originTarget, environment, vercel()), { deploymentId, origin: `https://${host}` });
  await assert.rejects(
    verifyVercel(originTarget, environment, vercel({ record: { ...deployment, url: "wrong-preview.vercel.app" } })),
    /origin other than the exact E2E target/
  );
});

test("finds the exact deployment and status on later pages and rejects a superseded success", async () => {
  const previewEnv = { ...env, GIT_REF: ref };
  await verifyVercel(target, previewEnv, vercel({ paginate: true }));
  await assert.rejects(
    verifyVercel(
      target,
      previewEnv,
      vercel({ paginate: true, incomplete: true }),
    ),
    /incomplete deployment page/,
  );
  await assert.rejects(
    verifyVercel(
      target,
      previewEnv,
      vercel({ paginate: true, newerState: "inactive" }),
    ),
    /current successful/,
  );
});

test("rejects a pilot deployment for another PR number or ref", async () => {
  const previewEnv = { ...env, GIT_REF: ref };
  await verifyVercel(target, previewEnv, vercel({ record: { ...deployment, gitSource: { ...deployment.gitSource, prId: 45 } } }));
  for (const gitSource of [
    { ...deployment.gitSource, prId: 46 },
    { ...deployment.gitSource, prId: 0 },
    { ...deployment.gitSource, ref: "feat/other" },
  ])
    await assert.rejects(
      verifyVercel(target, previewEnv, vercel({ record: { ...deployment, gitSource } })),
      /exact READY Git preview/,
    );
  await assert.rejects(verifyVercel(target, env, vercel()), /exact READY Git preview/);
});

const previewSource = { sha, expectedOrigin: `https://${host}` };
const vercelEnv = {
  VERCEL_CLIENT_ID: env.VERCEL_CLIENT_ID,
  VERCEL_CLIENT_SECRET: env.VERCEL_CLIENT_SECRET,
  VERCEL_INSTALLATION_ID: env.VERCEL_INSTALLATION_ID,
};

test("reads the Git source of a protected immutable preview origin through Vercel only", async () => {
  const paths = [];
  const stub = vercel({ record: { ...deployment, gitSource: { ...deployment.gitSource, prId: 45 } } });
  const request = (url, options) => {
    paths.push(`${url.origin}${url.pathname}`);
    return stub(url, options);
  };
  const result = await readProtectedPreviewSource(previewSource, vercelEnv, request);
  assert.deepEqual(result, { deploymentId, origin: `https://${host}`, ref, prId: 45 });
  assert.deepEqual(Object.keys(result).sort(), ["deploymentId", "origin", "prId", "ref"]);
  assert.deepEqual(paths, [
    "https://api.vercel.com/v2/oauth/access_token",
    `https://api.vercel.com/v13/deployments/${host}`,
    `https://api.vercel.com/v9/projects/${projectId}`,
    `https://api.vercel.com/v4/aliases/${host}`,
  ]);
  assert.ok(!JSON.stringify(result).includes(mintedToken));
  for (const prId of [undefined, null]) {
    assert.deepEqual(
      await readProtectedPreviewSource(
        previewSource,
        vercelEnv,
        vercel({ record: { ...deployment, gitSource: { ...deployment.gitSource, prId } } }),
      ),
      { deploymentId, origin: `https://${host}`, ref, prId: undefined },
    );
  }
});

test("requires an explicit request, credentials, a full SHA and an immutable origin before reading", async () => {
  const request = () => assert.fail("Inputs must be checked before any request");
  await assert.rejects(readProtectedPreviewSource(previewSource, vercelEnv), /explicit Vercel request/);
  for (const key of Object.keys(vercelEnv))
    for (const value of [undefined, " "])
      await assert.rejects(
        readProtectedPreviewSource(previewSource, { ...vercelEnv, [key]: value }, request),
        { message: "Preview metadata credentials are missing." },
      );
  for (const value of [undefined, "B".repeat(40), "b".repeat(39)])
    await assert.rejects(
      readProtectedPreviewSource({ ...previewSource, sha: value }, vercelEnv, request),
      /full lowercase head SHA/,
    );
  for (const expectedOrigin of [
    undefined,
    "",
    `http://${host}`,
    `https://${host}/`,
    "https://workspace-git-branch.vercel.app",
    "https://workspace.example.com",
  ])
    await assert.rejects(
      readProtectedPreviewSource({ sha, expectedOrigin }, vercelEnv, request),
      /immutable Vercel deployment ID or origin/,
    );
  await assert.rejects(
    readProtectedPreviewSource({ sha, deploymentId, expectedOrigin: undefined }, vercelEnv, request),
    /immutable Vercel deployment ID or origin/,
  );
});

test("rejects a preview source outside the exact protected READY Workspace deployment", async () => {
  for (const change of [
    { id: "not-a-deployment" },
    { projectId: "prj_other" },
    { ownerId: "team_other" },
    { target: "production" },
    { public: true },
    { customEnvironment: { slug: "staging" } },
    { readyState: "BUILDING" },
    { gitSource: { ...deployment.gitSource, type: "gitlab" } },
    { gitSource: { ...deployment.gitSource, repoId: 1 } },
    { gitSource: { ...deployment.gitSource, sha: "c".repeat(40) } },
    { gitSource: { ...deployment.gitSource, ref: "main" } },
    { gitSource: { ...deployment.gitSource, ref: "refs/heads/feat" } },
    { gitSource: { ...deployment.gitSource, ref: "feat..x" } },
    { gitSource: { ...deployment.gitSource, ref: undefined } },
    { gitSource: { ...deployment.gitSource, prId: 0 } },
    { gitSource: { ...deployment.gitSource, prId: -4 } },
    { gitSource: { ...deployment.gitSource, prId: "45" } },
    { gitSource: { ...deployment.gitSource, prId: 4.5 } },
    { gitSource: undefined },
    { url: "workspace-git-branch.vercel.app" },
  ])
    await assert.rejects(
      readProtectedPreviewSource(previewSource, vercelEnv, vercel({ record: { ...deployment, ...change } })),
      /exact READY Git preview/,
    );
  await assert.rejects(
    readProtectedPreviewSource(
      previewSource,
      vercelEnv,
      vercel({ record: { ...deployment, url: "wrong-preview.vercel.app" } }),
    ),
    /origin other than the exact E2E target/,
  );
  await assert.rejects(
    readProtectedPreviewSource(previewSource, vercelEnv, vercel({ settings: { ...project, ssoProtection: null } })),
    /Authentication/,
  );
  await assert.rejects(
    readProtectedPreviewSource(previewSource, vercelEnv, vercel({ settings: { ...project, accountId: "team_other" } })),
    /Authentication/,
  );
  for (const alias of [
    { alias: host, deploymentId, protectionBypass: { stub: { scope: "alias-protection-override" } } },
    { alias: host, deploymentId: "dpl_other" },
  ])
    await assert.rejects(
      readProtectedPreviewSource(previewSource, vercelEnv, vercel({ alias })),
      /protection exception/,
    );
  await readProtectedPreviewSource(previewSource, vercelEnv, vercel({ alias: { alias: host, deploymentId } }));
});

test("resolves only the approved non-default Neon branch and its pooled URI", async () => {
  const branchId = "br-preview-pilot";
  const uri =
    "postgresql://neondb_owner:synthetic-password@ep-preview-pooler.eu-west-1.aws.neon.tech/neondb?sslmode=require";
  const previewEnv = {
    ...env,
    GIT_REF: ref,
    APPROVED_NEON_BRANCH_ID: branchId,
    NEON_PROJECT_ID: "preview-project",
    NEON_API_KEY: "stub-neon-key",
  };
  const endpointId = "ep-preview";
  const endpoint = {
    id: endpointId,
    type: "read_write",
    branch_id: branchId,
    project_id: previewEnv.NEON_PROJECT_ID,
    host: "ep-preview.eu-west-1.aws.neon.tech",
  };
  const request =
    (change, endpoints = [endpoint], connectionUri = uri) =>
    async (input, options) => {
      const url = new URL(input);
      assert.equal(url.origin, "https://console.neon.tech");
      assert.equal(
        options.headers.Authorization,
        `Bearer ${previewEnv.NEON_API_KEY}`,
      );
      if (url.pathname.endsWith(`/branches/${branchId}`)) {
        return Response.json({
          branch: {
            id: branchId,
            project_id: previewEnv.NEON_PROJECT_ID,
            name: `preview/${ref}`,
            default: false,
            primary: false,
            parent_id: "br-main",
            ...change,
          },
        });
      }
      if (url.pathname.endsWith(`/branches/${branchId}/endpoints`))
        return Response.json({ endpoints });
      assert.ok(url.pathname.endsWith("/connection_uri"));
      assert.equal(url.searchParams.get("branch_id"), branchId);
      assert.equal(url.searchParams.get("endpoint_id"), endpointId);
      assert.equal(url.searchParams.get("pooled"), "true");
      return Response.json({ uri: connectionUri });
    };
  assert.deepEqual(await pooledNeonUrl(previewEnv, request()), {
    branchId,
    uri,
  });
  for (const change of [
    { id: "br-other" },
    { project_id: "other-project" },
    { name: "preview/other" },
    { default: true },
    { primary: true },
    { parent_id: null },
  ]) {
    await assert.rejects(
      pooledNeonUrl(previewEnv, request(change)),
      /approved non-default/,
    );
  }
  await assert.rejects(
    pooledNeonUrl(
      previewEnv,
      request({}, [{ ...endpoint, type: "read_only" }]),
    ),
    /unique read-write/,
  );
  await assert.rejects(
    pooledNeonUrl(previewEnv, request({}, [endpoint, endpoint])),
    /unique read-write/,
  );
  await assert.rejects(
    pooledNeonUrl(
      previewEnv,
      request({}, [endpoint], uri.replace("ep-preview", "ep-other")),
    ),
    /invalid pooled/,
  );
});

test("writes the masked pooled URI only to a private file", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-neon-test-"));
  const output = join(directory, "output");
  const uri =
    "postgresql://neondb_owner:stub%2Fsecret@ep-preview-pooler.test.neon.tech/neondb";
  const logs = [];
  try {
    stageNeonConnection(
      uri,
      { RUNNER_TEMP: directory, GITHUB_OUTPUT: output },
      (command) => logs.push(command),
    );
    const line = readFileSync(output, "utf8");
    assert.match(line, /^database_file=[^\n]+\n$/);
    assert.ok(!line.includes("stub"));
    const file = line.trim().slice("database_file=".length);
    assert.equal(readFileSync(file, "utf8"), uri);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(logs, [
      `::add-mask::${uri.replace("%", "%25")}`,
      "::add-mask::stub%252Fsecret",
      "::add-mask::stub/secret",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
