import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { productionStackConfig } from "./production-stack-config";

const inputs = {
  stateBucket: "deskohub-workspace-production-workspace-state",
  databaseVersion: "5",
  authVersion: "9",
  alertChannels: [
    "projects/deskohub-workspace-production/notificationChannels/123",
  ],
};

test("builds a production stack with pinned backend secret references and no schedules", async () => {
  const config = await Effect.runPromise(productionStackConfig(inputs));
  expect(JSON.parse(config)).toMatchObject({
    stage: "production",
    schedulesEnabled: false,
    alertNotificationChannels: inputs.alertChannels,
    secrets: [
      {
        consumers: ["api", "tasks-worker", "scheduler-worker"],
        environmentVariable: "DATABASE_URL",
        secretId: "workspace-database-url",
        version: "5",
      },
      {
        consumers: ["api"],
        environmentVariable: "BETTER_AUTH_SECRETS",
        secretId: "workspace-better-auth-secrets",
        version: "9",
      },
    ],
  });
  expect(config).not.toContain("posthogOtlp");
});

test("binds the pinned email credential to the API and both workers", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({ ...inputs, emailApiKeyVersion: "3" })
  );
  expect(JSON.parse(config)).toMatchObject({
    secrets: [
      {
        consumers: ["api", "tasks-worker", "scheduler-worker"],
        environmentVariable: "EMAIL_API_KEY",
        secretId: "workspace-email-api-key",
        version: "3",
      },
      { environmentVariable: "DATABASE_URL" },
      { environmentVariable: "BETTER_AUTH_SECRETS" },
    ],
  });
});

test("binds the pinned reservation access signing secret to the API and both workers", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({ ...inputs, reservationAccessVersion: "4" })
  );
  expect(JSON.parse(config)).toMatchObject({
    secrets: [
      {
        consumers: ["api", "tasks-worker", "scheduler-worker"],
        environmentVariable: "RESERVATION_ACCESS_TOKEN_SECRET",
        secretId: "workspace-reservation-access-token-secret",
        version: "4",
      },
      { environmentVariable: "DATABASE_URL" },
      { environmentVariable: "BETTER_AUTH_SECRETS" },
    ],
  });
});

test("binds a pinned review login secret only to the production API", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({
      ...inputs,
      reviewAccountCredentialsVersion: "7",
    })
  );
  expect(JSON.parse(config)).toMatchObject({
    secrets: [
      {
        consumers: ["api"],
        environmentVariable: "REVIEW_ACCOUNT_CREDENTIALS",
        secretId: "workspace-review-account-credentials",
        version: "7",
      },
      { environmentVariable: "DATABASE_URL" },
      { environmentVariable: "BETTER_AUTH_SECRETS" },
    ],
  });
});

test("rejects unpinned secrets and invalid alert channel names", async () => {
  for (const input of [
    { ...inputs, databaseVersion: "latest" },
    { ...inputs, reviewAccountCredentialsVersion: "latest" },
    { ...inputs, alertChannels: ["invalid"] },
  ]) {
    await expect(
      Effect.runPromise(productionStackConfig(input))
    ).rejects.toThrow();
  }
});

test("prints the immutable GitHub and production-only Vercel trust in a dry run", () => {
  const result = Bun.spawnSync(
    ["bash", `${import.meta.dir}/bootstrap-production-wif.sh`, "--dry-run"],
    { stderr: "pipe" }
  );
  expect(result.exitCode).toBe(0);
  const plan = result.stdout.toString();
  expect(plan).toContain(
    "repo:Deskohub@361691508/deskohub-site@1015951989:environment:workspace-gcp-production"
  );
  expect(plan).toContain("assertion.repository_owner_id");
  expect(plan).toContain("deploy-workspace-production.yml@refs/heads/main");
  expect(plan).toContain("vercel.com/filip-kalny-projects");
  expect(plan).toContain("prj_7FliQBcbBiBwGaO2JLrigicnXCRd");
  expect(plan).toContain("secrets create workspace-database-url");
  expect(plan).toContain("secrets create workspace-better-auth-secrets");
  expect(plan).not.toContain("secrets versions");
});
