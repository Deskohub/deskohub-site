import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { previewSettingPrefix } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import * as Effect from "effect/Effect";
import {
  missingProductionSettings,
  productionBackendSettings,
} from "../src/config/production-backend-settings";
import {
  decodeWorkspaceStackConfig,
  ImageDigest,
} from "../src/config/stack-config";
import { containers } from "../src/resources/service-declarations";
import { productionStackConfig } from "./production-stack-config";

const inputs = {
  stateBucket: "deskohub-workspace-production-workspace-state",
  databaseVersion: "5",
  authVersion: "9",
  alertChannels: [
    "projects/deskohub-workspace-production/notificationChannels/123",
  ],
};

test("builds a production stack with pinned backend secret references and its schedules enabled", async () => {
  const config = await Effect.runPromise(productionStackConfig(inputs));
  expect(JSON.parse(config)).toMatchObject({
    stage: "production",
    schedulesEnabled: true,
    alertNotificationChannels: inputs.alertChannels,
    secrets: [
      {
        consumers: ["api", "tasks-worker", "scheduler-worker", "webhooks"],
        environmentVariable: "DATABASE_URL",
        secretId: "workspace-database-url",
        version: "5",
      },
      {
        consumers: ["api", "tasks-worker", "scheduler-worker", "webhooks"],
        environmentVariable: "BETTER_AUTH_SECRETS",
        secretId: "workspace-better-auth-secrets",
        version: "9",
      },
    ],
  });
  expect(config).not.toContain("posthogOtlp");
  expect(config).not.toContain("backendEnvironment");
  expect(JSON.parse(config).secrets).toHaveLength(2);
});

test("binds the pinned email credential to every backend workload", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({ ...inputs, emailApiKeyVersion: "3" })
  );
  expect(JSON.parse(config)).toMatchObject({
    secrets: [
      {
        consumers: ["api", "tasks-worker", "scheduler-worker", "webhooks"],
        environmentVariable: "EMAIL_API_KEY",
        secretId: "workspace-email-api-key",
        version: "3",
      },
      { environmentVariable: "DATABASE_URL" },
      { environmentVariable: "BETTER_AUTH_SECRETS" },
    ],
  });
});

test("binds the pinned reservation access signing secret to every backend workload", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({ ...inputs, reservationAccessVersion: "4" })
  );
  expect(JSON.parse(config)).toMatchObject({
    secrets: [
      {
        consumers: ["api", "tasks-worker", "scheduler-worker", "webhooks"],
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

const backendWorkloads = [
  "api",
  "tasks-worker",
  "scheduler-worker",
  "webhooks",
];

test("binds each provisioned worker secret at its pinned version", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({
      ...inputs,
      optionalSecretVersions: {
        FIO_RECEIVING_ACCOUNTS: "2",
        CHECKOUT_PAY_STATE_KEYS: "3",
        CLOUDINARY_API_KEY: "4",
        CLOUDINARY_API_SECRET: "5",
        DOTYPOS_CLIENT_SECRET: "6",
        DOTYPOS_REFRESH_TOKEN: "7",
        IGLOOHOME_CLIENT_SECRET: "8",
        GOOGLE_CALENDAR_PRIVATE_KEY: "9",
        NEXI_API_KEY: "10",
        POSTHOG_EMAIL_SECRET_KEY: "11",
        POSTHOG_API_KEY: "12",
      },
      backendEnvironment: { NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic" },
    })
  );
  expect(JSON.parse(config).secrets).toEqual([
    {
      consumers: ["api", "tasks-worker"],
      environmentVariable: "FIO_RECEIVING_ACCOUNTS",
      secretId: "workspace-fio-receiving-accounts",
      version: "2",
    },
    ...[
      ["CHECKOUT_PAY_STATE_KEYS", "workspace-checkout-pay-state-keys", "3"],
      ["CLOUDINARY_API_KEY", "workspace-cloudinary-api-key", "4"],
      ["CLOUDINARY_API_SECRET", "workspace-cloudinary-api-secret", "5"],
      ["DOTYPOS_CLIENT_SECRET", "workspace-dotypos-client-secret", "6"],
      ["DOTYPOS_REFRESH_TOKEN", "workspace-dotypos-refresh-token", "7"],
      ["IGLOOHOME_CLIENT_SECRET", "workspace-igloohome-client-secret", "8"],
      [
        "GOOGLE_CALENDAR_PRIVATE_KEY",
        "workspace-google-calendar-private-key",
        "9",
      ],
      ["NEXI_API_KEY", "workspace-nexi-api-key", "10"],
      ["POSTHOG_EMAIL_SECRET_KEY", "workspace-posthog-email-secret-key", "11"],
      ["POSTHOG_API_KEY", "workspace-posthog-api-key", "12"],
    ].map(([environmentVariable, secretId, version]) => ({
      consumers: backendWorkloads,
      environmentVariable,
      secretId,
      version,
    })),
    expect.objectContaining({ environmentVariable: "DATABASE_URL" }),
    expect.objectContaining({ environmentVariable: "BETTER_AUTH_SECRETS" }),
  ]);
});

test("binds versioned email webhook secrets to the API and the webhooks service", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({
      ...inputs,
      optionalSecretVersions: {
        RESEND_WEBHOOK_SECRET: "13",
        POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET: "14",
      },
    })
  );
  expect(JSON.parse(config).secrets.slice(0, 2)).toEqual([
    {
      consumers: ["api", "webhooks"],
      environmentVariable: "RESEND_WEBHOOK_SECRET",
      secretId: "workspace-resend-webhook-secret",
      version: "13",
    },
    {
      consumers: ["api", "webhooks"],
      environmentVariable: "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
      secretId: "workspace-posthog-email-webhook-signing-secret",
      version: "14",
    },
  ]);
});

test("gives the key that deletes PostHog persons to the scheduler worker alone", async () => {
  const config = await Effect.runPromise(
    productionStackConfig({
      ...inputs,
      optionalSecretVersions: { POSTHOG_PERSON_PRIVACY_API_KEY: "15" },
    })
  );
  expect(JSON.parse(config).secrets[0]).toEqual({
    consumers: ["scheduler-worker"],
    environmentVariable: "POSTHOG_PERSON_PRIVACY_API_KEY",
    secretId: "workspace-posthog-person-privacy-api-key",
    version: "15",
  });
});

test("binds the active accounting snapshot key under its ID-named variable", async () => {
  const config = JSON.parse(
    await Effect.runPromise(
      productionStackConfig({
        ...inputs,
        accountingSnapshotKey: { keyId: "K202608", version: "2" },
      })
    )
  );
  expect(config.secrets[0]).toEqual({
    consumers: backendWorkloads,
    environmentVariable: "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_K202608",
    secretId: "workspace-accounting-document-snapshot-key-k202608",
    version: "2",
  });
  expect(config.backendEnvironment).toEqual({
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
  });
});

test("carries configured plain backend settings", async () => {
  const config = JSON.parse(
    await Effect.runPromise(
      productionStackConfig({
        ...inputs,
        optionalSecretVersions: { FIO_RECEIVING_ACCOUNTS: "2" },
        backendEnvironment: {
          WORKSPACE_PAYMENT_PROVIDER: "nexi",
          DOTYPOS_API_TIMEOUT: "30000",
        },
      })
    )
  );
  expect(config.backendEnvironment).toEqual({
    WORKSPACE_PAYMENT_PROVIDER: "nexi",
    DOTYPOS_API_TIMEOUT: "30000",
  });
});

test("rejects a supplied worker secret version that is not pinned", async () => {
  for (const input of [
    { ...inputs, optionalSecretVersions: { NEXI_API_KEY: "latest" } },
    { ...inputs, optionalSecretVersions: { FIO_RECEIVING_ACCOUNTS: "0" } },
    {
      ...inputs,
      accountingSnapshotKey: { keyId: "K202608", version: "latest" },
    },
    { ...inputs, accountingSnapshotKey: { keyId: "k-bad", version: "2" } },
    { ...inputs, backendEnvironment: { WORKSPACE_PAYMENT_PROVIDER: "mock" } },
  ]) {
    await expect(
      Effect.runPromise(productionStackConfig(input))
    ).rejects.toThrow();
  }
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
  // The stack manages the queue publishers' actAs grants on the tasks
  // invoker, so the deployer may set that account's IAM policy alone.
  const project = "deskohub-workspace-production";
  const serviceAccount = (name: string) =>
    `${name}@${project}.iam.gserviceaccount.com`;
  const tasksInvoker = serviceAccount("workspace-tasks-invoker");
  expect(plan).toContain(
    "gcloud iam roles create workspaceServiceAccountIamManager --project deskohub-workspace-production --title Workspace\\ service\\ account\\ IAM\\ manager --permissions iam.serviceAccounts.get\\,iam.serviceAccounts.getIamPolicy\\,iam.serviceAccounts.setIamPolicy"
  );
  expect(
    plan
      .split("\n")
      .filter((line) =>
        line.includes("roles/workspaceServiceAccountIamManager")
      )
  ).toEqual([
    `+ gcloud iam service-accounts add-iam-policy-binding ${tasksInvoker} --project deskohub-workspace-production --member serviceAccount:${serviceAccount("workspace-deployer")} --role projects/deskohub-workspace-production/roles/workspaceServiceAccountIamManager --format=none`,
  ]);
  expect(plan).not.toMatch(
    new RegExp(
      `add-iam-policy-binding ${tasksInvoker} [^\\n]*--member serviceAccount:workspace-(?:api|tasks-worker|scheduler-worker|webhooks)@`
    )
  );
});

const plainSettings = {
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
  DOTYPOS_API_TIMEOUT: "30000",
  DOTYPOS_API_URL: "https://dotypos.example.test",
  EMAIL_CAMPAIGN_ADMIN_INBOX: testEmailAddress("admin"),
  EMAIL_CAMPAIGN_FROM: testEmailAddress("campaigns"),
  EMAIL_CAMPAIGN_REPLY_TO: testEmailAddress("hello"),
  IGLOOHOME_API_TIMEOUT: "10000",
  IGLOOHOME_API_URL: "https://igloohome.example.test",
  IGLOOHOME_AUTH_URL: "https://auth.igloohome.example.test",
  NEXI_API_ORIGIN: "https://nexi.example.test",
  NEXI_CHECKOUT_CURRENCY_OVERRIDE: "EUR",
  NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_synthetic",
  POSTHOG_API_HOST: "https://posthog.example.test",
  POSTHOG_INGEST_HOST: "https://ingest.example.test",
  POSTHOG_PROJECT_ID: "1",
  WORKSPACE_CACHE_INVALIDATION_ENABLED: "true",
  WORKSPACE_PAYMENT_PROVIDER: "nexi",
  WORKSPACE_WEBHOOKS_ORIGIN: "https://webhooks.workspace.deskohub.cz",
};

const deploySettings = Object.entries(productionBackendSettings).flatMap(
  ([name, setting]) => (setting.from === "deploy" ? [{ name, ...setting }] : [])
);

/** A deploy job that supplies every setting, optional ones included. */
const completeEnvironment = {
  GCP_PRODUCTION_STATE_BUCKET: inputs.stateBucket,
  GCP_PRODUCTION_ALERT_CHANNELS: inputs.alertChannels.join(","),
  ...Object.fromEntries(
    deploySettings.map(({ variable }) => [
      variable,
      new Map(Object.entries(plainSettings)).get(variable) ??
        (variable.endsWith("_VERSION") ? "1" : "synthetic"),
    ])
  ),
};

const runEntrypoint = (environment: Record<string, string>) =>
  Bun.spawnSync(["bun", `${import.meta.dir}/production-stack-config.ts`], {
    env: {
      PATH: process.env.PATH ?? "",
      ...completeEnvironment,
      ...environment,
    },
    stderr: "pipe",
  });

test("stops the release and names every required setting the deploy job lacks", () => {
  // An unset GitHub variable arrives as an empty string.
  const result = runEntrypoint({
    GCP_PRODUCTION_NEXI_API_KEY_VERSION: "",
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "",
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout.toString()).toBe("");
  const report = result.stderr.toString();
  for (const name of [
    "NEXI_API_KEY",
    "GCP_PRODUCTION_NEXI_API_KEY_VERSION",
    "NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME",
  ]) {
    expect(report).toContain(name);
  }
  expect(report).not.toContain("DOTYPOS_API_URL");
});

test("reports each required setting that is removed, and no optional one", () => {
  expect(missingProductionSettings(completeEnvironment)).toEqual([]);
  for (const { name, variable, optional } of deploySettings) {
    const report = missingProductionSettings({
      ...completeEnvironment,
      [variable]: "",
    });
    expect({ name, reported: report.length }).toEqual({
      name,
      reported: optional ? 0 : 1,
    });
    if (!optional) expect(report[0]).toContain(`${name} `);
  }
});

test("Google sign-in cannot be dropped by leaving its settings out", () => {
  const report = missingProductionSettings({
    ...completeEnvironment,
    GOOGLE_CLIENT_ID: "",
    GCP_PRODUCTION_GOOGLE_CLIENT_SECRET_VERSION: "",
  });
  expect(report).toHaveLength(2);
  expect(report[0]).toContain("GOOGLE_CLIENT_ID ");
  expect(report[1]).toContain("GOOGLE_CLIENT_SECRET ");
});

test("the production services carry exactly the settings declared as supplied", async () => {
  const result = runEntrypoint({});
  expect(result.stderr.toString()).toBe("");
  const config = await Effect.runPromise(
    decodeWorkspaceStackConfig(JSON.parse(result.stdout.toString()))
  );
  const digest = ImageDigest.make(`sha256:${"1".repeat(64)}`);
  const carried = (
    ["api", "tasks-worker", "scheduler-worker", "webhooks"] as const
  ).flatMap((workload) =>
    containers(config, workload, digest).flatMap(({ env }) =>
      env.map(({ name }) => name)
    )
  );
  const supplied = Object.entries(productionBackendSettings).flatMap(
    ([name, { from }]) =>
      from === "deploy" || from === "stack"
        ? [
            name.replace(
              "*",
              plainSettings.ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID ?? ""
            ),
          ]
        : []
  );
  expect([...new Set(carried)].sort()).toEqual(supplied.sort());
  // A production service with one of these doesn't start.
  expect(
    carried.filter((name) => name.startsWith(previewSettingPrefix))
  ).toEqual([]);
});

test("reads secret versions and plain settings from the deploy job", () => {
  const result = runEntrypoint({
    GCP_PRODUCTION_FIO_RECEIVING_ACCOUNTS_VERSION: "2",
    GCP_PRODUCTION_POSTHOG_EMAIL_SECRET_KEY_VERSION: "",
    IGLOOHOME_API_URL: "",
  });
  expect(result.exitCode).toBe(0);
  const config = JSON.parse(result.stdout.toString());
  const versions = Object.fromEntries(
    config.secrets.map(
      (secret: { environmentVariable: string; version: string }) => [
        secret.environmentVariable,
        secret.version,
      ]
    )
  );
  expect(versions).toMatchObject({
    FIO_RECEIVING_ACCOUNTS: "2",
    ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_K202608: "1",
    DATABASE_URL: "1",
  });
  expect(versions).not.toHaveProperty("POSTHOG_EMAIL_SECRET_KEY");
  expect(config.backendEnvironment).toMatchObject({
    NEXI_API_ORIGIN: "https://nexi.example.test",
    EMAIL_CAMPAIGN_FROM: testEmailAddress("campaigns"),
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
  });
  expect(config.backendEnvironment).not.toHaveProperty("IGLOOHOME_API_URL");
});

test("binds the mobile update secrets only to the API", () => {
  const mobileSecrets = (environment: Record<string, string>) => {
    const result = runEntrypoint(environment);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()).secrets.filter(
      ({ environmentVariable }: { environmentVariable: string }) =>
        environmentVariable.startsWith("MOBILE_UPDATES_")
    );
  };

  expect(
    mobileSecrets({
      GCP_PRODUCTION_MOBILE_UPDATES_SIGNING_PRIVATE_KEY_VERSION: "3",
      GCP_PRODUCTION_MOBILE_UPDATES_PUBLISH_TOKEN_VERSION: "4",
    })
  ).toEqual([
    {
      consumers: ["api"],
      environmentVariable: "MOBILE_UPDATES_SIGNING_PRIVATE_KEY",
      secretId: "workspace-mobile-updates-signing-private-key",
      version: "3",
    },
    {
      consumers: ["api"],
      environmentVariable: "MOBILE_UPDATES_PUBLISH_TOKEN",
      secretId: "workspace-mobile-updates-publish-token",
      version: "4",
    },
  ]);
});

test("binds the analytics warehouse source token to the API and the webhooks service", () => {
  const sourceTokenSecrets = (environment: Record<string, string>) => {
    const result = runEntrypoint(environment);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()).secrets.filter(
      ({ environmentVariable }: { environmentVariable: string }) =>
        environmentVariable === "ANALYTICS_WAREHOUSE_SOURCE_TOKEN"
    );
  };

  expect(
    sourceTokenSecrets({
      GCP_PRODUCTION_ANALYTICS_WAREHOUSE_SOURCE_TOKEN_VERSION: "2",
    })
  ).toEqual([
    {
      consumers: ["api", "webhooks"],
      environmentVariable: "ANALYTICS_WAREHOUSE_SOURCE_TOKEN",
      secretId: "workspace-analytics-warehouse-source-token",
      version: "2",
    },
  ]);
});

test("binds the Dotypos reservation webhook secret only to the webhooks service", () => {
  const reservationSecrets = (environment: Record<string, string>) => {
    const result = runEntrypoint(environment);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()).secrets.filter(
      ({ environmentVariable }: { environmentVariable: string }) =>
        environmentVariable === "DOTYPOS_RESERVATION_WEBHOOK_SECRET"
    );
  };

  expect(
    reservationSecrets({
      GCP_PRODUCTION_DOTYPOS_RESERVATION_WEBHOOK_SECRET_VERSION: "3",
    })
  ).toEqual([
    {
      consumers: ["webhooks"],
      environmentVariable: "DOTYPOS_RESERVATION_WEBHOOK_SECRET",
      secretId: "workspace-dotypos-reservation-webhook-secret",
      version: "3",
    },
  ]);
});

test("maps the webhooks custom domain only when the deploy job sets it", () => {
  const configured = (environment: Record<string, string>) => {
    const result = runEntrypoint(environment);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()).webhooksCustomDomain;
  };

  // The deploy job passes an unset repository variable as an empty string.
  expect(configured({})).toBeUndefined();
  expect(configured({ WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN: "" })).toBeUndefined();
  expect(
    configured({
      WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN: "webhooks.workspace.deskohub.cz",
    })
  ).toBe("webhooks.workspace.deskohub.cz");
  expect(
    runEntrypoint({
      WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN:
        "https://webhooks.workspace.deskohub.cz",
    }).exitCode
  ).not.toBe(0);
});

test("requires a public HTTPS origin for production payment callbacks", () => {
  expect(runEntrypoint({ WORKSPACE_WEBHOOKS_ORIGIN: "" }).exitCode).not.toBe(0);
  const deployed = runEntrypoint({
    WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN: "webhooks.workspace.deskohub.cz",
  });
  expect(deployed.exitCode).toBe(0);
  expect(JSON.parse(deployed.stdout.toString())).toMatchObject({
    webhooksCustomDomain: "webhooks.workspace.deskohub.cz",
    webhooksOrigin: "https://webhooks.workspace.deskohub.cz",
  });
  expect(
    runEntrypoint({
      WORKSPACE_WEBHOOKS_ORIGIN: "http://webhooks.workspace.deskohub.cz",
    }).exitCode
  ).not.toBe(0);
});

test("fails the deploy job on an accounting key ID without its version", () => {
  const result = runEntrypoint({
    GCP_PRODUCTION_ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_VERSION: "",
  });
  expect(result.exitCode).not.toBe(0);
});

test("the production deploy job passes every declared setting to the stack config", async () => {
  const workflow = await Bun.file(
    new URL(
      "../../../.github/workflows/deploy-workspace-production.yml",
      import.meta.url
    )
  ).text();
  const passed = (name: string) =>
    workflow.includes(`      ${name}: \${{ vars.${name} }}\n`);
  for (const name of [
    ...deploySettings.map(({ variable }) => variable),
    "WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN",
  ]) {
    expect({ name, passed: passed(name) }).toEqual({ name, passed: true });
  }
  expect(workflow).not.toContain(previewSettingPrefix);
});
