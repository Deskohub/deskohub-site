import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxServiceAccount } from "./config/stack-config.test-utils";

const bootstrapScript = new URL(
  "../scripts/bootstrap-sandbox-wif.sh",
  import.meta.url
).pathname;

const runBootstrap = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["bash", bootstrapScript, ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  });

const dryRunArgs = [
  "--dry-run",
  "--project-id",
  "deskohub-ws-sandbox",
  "--project-number",
  "123456789012",
  "--vercel-team-slug",
  "example-team",
  "--vercel-project",
  "example-frontend",
  "--vercel-owner-id",
  "team_example1001",
  "--vercel-project-id",
  "prj_example2002",
];

const vercelPool =
  "projects/123456789012/locations/global/workloadIdentityPools/workspace-vercel";

/**
 * Run the script live against a stub `gcloud` that answers lookups from
 * the environment and records every call, so live-only guards can be
 * tested without Google Cloud.
 */
const runLiveBootstrap = (
  answers: {
    projectNumber: string;
    /** Quota refusals before the frontend preview account is created. */
    serviceAccountQuotaFailures?: number;
    /** Account creation races another run that created it. */
    serviceAccountAlreadyExists?: boolean;
    /** Provider names gcloud lists for the Vercel pool. */
    vercelProviders?: string;
    vercelJwksJson?: string;
    vercelJwksLookupFails?: boolean;
  },
  ...args: ReadonlyArray<string>
) => {
  const directory = mkdtempSync(join(tmpdir(), "bootstrap-gcloud-"));
  const log = join(directory, "calls.log");
  const sleepLog = join(directory, "sleep.log");
  const billingLog = join(directory, "billing.log");
  const quotaCounter = join(directory, "quota.count");
  const stub = join(directory, "gcloud");
  writeFileSync(
    stub,
    `#!/usr/bin/env bash
echo "$*" >> "${log}"
case "$*" in
  *"projects describe"*"value(projectNumber)"*) echo "$STUB_PROJECT_NUMBER" ;;
  *"billing projects describe"*) echo "$CLOUDSDK_BILLING_QUOTA_PROJECT" >> "${billingLog}"; echo True ;;
  *"service-accounts create workspace-frontend-preview "*)
    if [ -n "$STUB_ACCOUNT_EXISTS" ]; then
      echo "ERROR: (gcloud.iam.service-accounts.create) Resource in projects is the subject of a conflict: Service account workspace-frontend-preview already exists within project" >&2
      exit 1
    fi
    count=$(cat "${quotaCounter}" 2>/dev/null || echo 0)
    if [ "$count" -lt "\${STUB_SA_QUOTA_FAILURES:-0}" ]; then
      echo $((count + 1)) > "${quotaCounter}"
      echo "ERROR: (gcloud.iam.service-accounts.create) RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Service Account Creation Requests'" >&2
      exit 1
    fi ;;
  *"providers list"*"workspace-vercel"*) printf '%s\n' "$STUB_VERCEL_PROVIDERS" ;;
  *"workspace-vercel"*"value(oidc.issuerUri)"*) echo https://oidc.vercel.com/example-team ;;
  *"workspace-vercel"*"value(oidc.jwksJson)"*) [ -n "$STUB_VERCEL_JWKS_FAILS" ] && exit 1; echo "$STUB_VERCEL_JWKS" ;;
  *describe*) exit 1 ;;
esac
`
  );
  chmodSync(stub, 0o755);
  writeFileSync(
    join(directory, "sleep"),
    `#!/usr/bin/env bash
echo "$*" >> "${sleepLog}"
`
  );
  chmodSync(join(directory, "sleep"), 0o755);
  const result = Bun.spawnSync(["bash", bootstrapScript, ...args], {
    env: {
      PATH: `${directory}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      STUB_PROJECT_NUMBER: answers.projectNumber,
      STUB_SA_QUOTA_FAILURES: String(answers.serviceAccountQuotaFailures ?? 0),
      STUB_ACCOUNT_EXISTS: answers.serviceAccountAlreadyExists ? "1" : "",
      STUB_VERCEL_PROVIDERS:
        answers.vercelProviders ?? `${vercelPool}/providers/vercel`,
      STUB_VERCEL_JWKS: answers.vercelJwksJson ?? "",
      STUB_VERCEL_JWKS_FAILS: answers.vercelJwksLookupFails ? "1" : "",
    },
  });
  const lines = (path: string) =>
    Bun.spawnSync(["cat", path]).stdout.toString().split("\n").filter(Boolean);
  const recorded = {
    calls: lines(log),
    sleeps: lines(sleepLog),
    billingQuotaProjects: lines(billingLog),
  };
  rmSync(directory, { recursive: true, force: true });
  return { result, ...recorded };
};

const liveArgs = dryRunArgs.filter((arg) => arg !== "--dry-run");

describe("sandbox bootstrap script", () => {
  test("refuses a project number that is not the project's before any change", () => {
    const { result, calls } = runLiveBootstrap(
      { projectNumber: "999999999999" },
      ...liveArgs
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("--project-number");
    expect(calls).toEqual([
      "projects describe deskohub-ws-sandbox --format=value(projectNumber)",
    ]);
  });

  const frontendGrant = (calls: ReadonlyArray<string>) =>
    calls.some(
      (call) =>
        call.startsWith(
          "iam service-accounts add-iam-policy-binding workspace-frontend-preview@"
        ) && call.includes("workloadIdentityUser")
    );

  const accountCreations = (calls: ReadonlyArray<string>) =>
    calls.filter((call) => call.startsWith("iam service-accounts create "));

  test("grants the frontend preview identity once the Vercel provider is trusted", () => {
    const { result, calls } = runLiveBootstrap(
      { projectNumber: "123456789012" },
      ...liveArgs
    );
    expect(result.exitCode).toBe(0);
    expect(frontendGrant(calls)).toBe(true);
  });

  test.each([
    {
      answers: {
        vercelProviders: `${vercelPool}/providers/vercel\n${vercelPool}/providers/other`,
      },
      message: "must contain only provider vercel",
    },
    {
      answers: { vercelJwksJson: '{"keys":[]}' },
      message: "uploaded signing keys",
    },
    {
      answers: { vercelJwksLookupFails: true },
      message: "could not read the signing keys",
    },
  ])(
    "withholds the frontend preview identity when the Vercel provider is not trusted: $message",
    ({ answers, message }) => {
      const { result, calls } = runLiveBootstrap(
        { projectNumber: "123456789012", ...answers },
        ...liveArgs
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(message);
      expect(frontendGrant(calls)).toBe(false);
    }
  );

  test("charges the billing check to the sandbox project's quota", () => {
    const { billingQuotaProjects } = runLiveBootstrap(
      { projectNumber: "123456789012" },
      ...liveArgs
    );
    expect(billingQuotaProjects).toEqual(["deskohub-ws-sandbox"]);
  });

  test("retries service account creation through the per-minute quota", () => {
    const { result, calls, sleeps } = runLiveBootstrap(
      { projectNumber: "123456789012", serviceAccountQuotaFailures: 2 },
      ...liveArgs
    );
    expect(result.exitCode).toBe(0);
    expect(accountCreations(calls)).toHaveLength(3);
    expect(sleeps).toEqual(["15", "30"]);
  });

  test("counts an account another run already created as created", () => {
    const { result, calls } = runLiveBootstrap(
      { projectNumber: "123456789012", serviceAccountAlreadyExists: true },
      ...liveArgs
    );
    expect(result.exitCode).toBe(0);
    expect(accountCreations(calls)).toHaveLength(1);
    expect(frontendGrant(calls)).toBe(true);
  });

  test("stops after bounded quota retries", () => {
    const { result, calls, sleeps } = runLiveBootstrap(
      { projectNumber: "123456789012", serviceAccountQuotaFailures: 100 },
      ...liveArgs
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("RESOURCE_EXHAUSTED");
    expect(accountCreations(calls)).toHaveLength(6);
    expect(sleeps).toEqual(["15", "30", "60", "60", "60"]);
    expect(frontendGrant(calls)).toBe(false);
  });

  test("grants Vercel's preview identity and nothing else", () => {
    const { result, calls } = runLiveBootstrap(
      { projectNumber: "123456789012" },
      ...liveArgs
    );
    expect(result.exitCode).toBe(0);
    expect(calls.filter((call) => call.includes("iam-policy-binding"))).toEqual(
      [
        `iam service-accounts add-iam-policy-binding ${sandboxServiceAccount("workspace-frontend-preview")} --project deskohub-ws-sandbox --role roles/iam.workloadIdentityUser --format=none --member principal://iam.googleapis.com/${vercelPool}/subject/owner:example-team:project:example-frontend:environment:preview`,
      ]
    );
    expect(
      calls.filter((call) => call.includes("workload-identity-pools create "))
    ).toHaveLength(1);
    expect(calls.some((call) => call.startsWith("storage "))).toBe(false);
  });

  test("enables the federation, scheduling and trace APIs", () => {
    const output = runBootstrap(...dryRunArgs).stdout.toString();
    const enabled = output.match(/gcloud services enable ([^\n]*)\n/)?.[1];
    for (const api of [
      "cloudtrace.googleapis.com",
      "cloudscheduler.googleapis.com",
      "compute.googleapis.com",
      "sts.googleapis.com",
      "iamcredentials.googleapis.com",
    ]) {
      expect(enabled?.split(" ")).toContain(api);
    }
  });

  test("trusts Vercel only for the project's preview deployments", () => {
    const output = runBootstrap(...dryRunArgs).stdout.toString();
    const providerFlags =
      "--issuer-uri https://oidc.vercel.com/example-team --allowed-audiences https://vercel.com/example-team --attribute-mapping google.subject=assertion.sub\\,attribute.owner_id=assertion.owner_id\\,attribute.project_id=assertion.project_id\\,attribute.environment=assertion.environment --attribute-condition assertion.owner_id==\\'team_example1001\\'\\ \\&\\&\\ assertion.project_id==\\'prj_example2002\\'\\ \\&\\&\\ assertion.environment==\\'preview\\'\n";
    expect(output).toContain(
      "+ gcloud iam workload-identity-pools create workspace-vercel --project deskohub-ws-sandbox --location global --display-name Vercel\\ OIDC\n"
    );
    expect(output).toContain(
      `+ gcloud iam workload-identity-pools providers create-oidc vercel --project deskohub-ws-sandbox --location global --workload-identity-pool workspace-vercel --display-name Vercel\\ preview ${providerFlags}`
    );
    expect(output).toContain(
      `+ gcloud iam workload-identity-pools providers update-oidc vercel --project deskohub-ws-sandbox --location global --workload-identity-pool workspace-vercel ${providerFlags}`
    );
    const frontend = sandboxServiceAccount("workspace-frontend-preview");
    expect(output).toContain(
      "gcloud iam service-accounts create workspace-frontend-preview "
    );
    const frontendGrants = output
      .split("\n")
      .filter((line) => line.includes(frontend));
    expect(frontendGrants).toEqual([
      `+ gcloud iam service-accounts add-iam-policy-binding ${frontend} --project deskohub-ws-sandbox --role roles/iam.workloadIdentityUser --format=none --member principal://iam.googleapis.com/${vercelPool}/subject/owner:example-team:project:example-frontend:environment:preview`,
      `WORKSPACE_FRONTEND_SERVICE_ACCOUNT=${frontend}`,
    ]);
    expect(output).toContain(
      "WORKSPACE_GCP_PROJECT_NUMBER=123456789012\nWORKSPACE_WIF_POOL=workspace-vercel\nWORKSPACE_WIF_PROVIDER=vercel\n"
    );
  });

  test.each([
    ["--vercel-owner-id", "team_x' || true || '"],
    ["--vercel-project-id", "example-project"],
    ["--vercel-project", "example:environment:production"],
    ["--vercel-team-slug", ""],
  ] as const)(
    "rejects a %s that could widen the provider condition",
    (flag, value) => {
      const args = [...dryRunArgs];
      args[args.indexOf(flag) + 1] = value;
      const result = runBootstrap(...args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(flag);
      expect(result.stdout.toString()).toBe("");
    }
  );

  // owner:example-team:project:<name>:environment:preview is 47 bytes
  // plus the project name; Google maps subjects of at most 127 bytes.
  test("accepts a preview subject of 127 bytes", () => {
    const args = [...dryRunArgs];
    args[args.indexOf("--vercel-project") + 1] = "p".repeat(80);
    expect(runBootstrap(...args).exitCode).toBe(0);
  });

  test("rejects a preview subject of 128 bytes before any change", () => {
    const args = [...dryRunArgs];
    args[args.indexOf("--vercel-project") + 1] = "p".repeat(81);
    const result = runBootstrap(...args);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("127 bytes");
    expect(result.stdout.toString()).toBe("");
  });

  test("rejects a multibyte project name in a UTF-8 locale", () => {
    // 41 two-byte letters: 88 characters but 129 bytes of subject, and
    // [a-z] admits them under en_US.UTF-8 collation.
    const args = [...dryRunArgs];
    args[args.indexOf("--vercel-project") + 1] = "\u00e9".repeat(41);
    const result = Bun.spawnSync(["bash", bootstrapScript, ...args], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LC_ALL: "en_US.UTF-8",
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("--vercel-project");
    expect(result.stdout.toString()).toBe("");
  });

  test("passes bash -n", () => {
    const result = Bun.spawnSync(["bash", "-n", bootstrapScript]);
    expect(result.exitCode).toBe(0);
  });
});
