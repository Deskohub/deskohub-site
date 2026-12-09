import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import * as Effect from "effect/Effect";
import {
  backendPlainVariables,
  optionalSecrets,
  productionStackConfig,
} from "./production-stack-config";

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
          FIO_QR_PAYMENTS_ENABLED: "true",
          WORKSPACE_PAYMENT_PROVIDER: "nexi",
          DOTYPOS_API_TIMEOUT: "30000",
        },
      })
    )
  );
  expect(config.backendEnvironment).toEqual({
    FIO_QR_PAYMENTS_ENABLED: "true",
    WORKSPACE_PAYMENT_PROVIDER: "nexi",
    DOTYPOS_API_TIMEOUT: "30000",
  });
});

test("fails closed on enabled fio payments without receiving accounts", async () => {
  await expect(
    Effect.runPromise(
      productionStackConfig({
        ...inputs,
        backendEnvironment: { FIO_QR_PAYMENTS_ENABLED: "true" },
      })
    )
  ).rejects.toThrow();
  // Disabled fio needs no accounts.
  await Effect.runPromise(
    productionStackConfig({
      ...inputs,
      backendEnvironment: { FIO_QR_PAYMENTS_ENABLED: "false" },
    })
  );
});

test("fails closed on Cloudinary credentials without the cloud name", async () => {
  const cloudinary = {
    ...inputs,
    optionalSecretVersions: {
      CLOUDINARY_API_KEY: "1",
      CLOUDINARY_API_SECRET: "1",
    },
  };
  await expect(
    Effect.runPromise(productionStackConfig(cloudinary))
  ).rejects.toThrow();
  const config = JSON.parse(
    await Effect.runPromise(
      productionStackConfig({
        ...cloudinary,
        backendEnvironment: { NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic" },
      })
    )
  );
  expect(config.backendEnvironment).toEqual({
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic",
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

const runEntrypoint = (environment: Record<string, string>) =>
  Bun.spawnSync(["bun", `${import.meta.dir}/production-stack-config.ts`], {
    env: {
      PATH: process.env.PATH ?? "",
      GCP_PRODUCTION_STATE_BUCKET: inputs.stateBucket,
      GCP_PRODUCTION_DATABASE_URL_VERSION: "5",
      GCP_PRODUCTION_AUTH_SIGNING_KEYS_VERSION: "9",
      GCP_PRODUCTION_ALERT_CHANNELS: inputs.alertChannels.join(","),
      ...environment,
    },
    stderr: "pipe",
  });

test("reads worker secret versions and plain settings from the deploy job", () => {
  const unset = runEntrypoint({});
  expect(unset.exitCode).toBe(0);
  expect(JSON.parse(unset.stdout.toString()).secrets).toHaveLength(2);

  const result = runEntrypoint({
    GCP_PRODUCTION_FIO_RECEIVING_ACCOUNTS_VERSION: "2",
    GCP_PRODUCTION_NEXI_API_KEY_VERSION: "3",
    GCP_PRODUCTION_ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_VERSION: "4",
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
    FIO_QR_PAYMENTS_ENABLED: "true",
    NEXI_API_ORIGIN: "https://nexi.example.test",
    EMAIL_CAMPAIGN_FROM: testEmailAddress("campaigns"),
    EMAIL_CAMPAIGN_REPLY_TO: testEmailAddress("hello"),
    EMAIL_CAMPAIGN_ADMIN_INBOX: testEmailAddress("admin"),
  });
  expect(result.exitCode).toBe(0);
  const config = JSON.parse(result.stdout.toString());
  expect(
    config.secrets.map(
      ({ environmentVariable }: { environmentVariable: string }) =>
        environmentVariable
    )
  ).toEqual([
    "FIO_RECEIVING_ACCOUNTS",
    "NEXI_API_KEY",
    "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_K202608",
    "DATABASE_URL",
    "BETTER_AUTH_SECRETS",
  ]);
  expect(config.backendEnvironment).toEqual({
    FIO_QR_PAYMENTS_ENABLED: "true",
    NEXI_API_ORIGIN: "https://nexi.example.test",
    EMAIL_CAMPAIGN_FROM: testEmailAddress("campaigns"),
    EMAIL_CAMPAIGN_REPLY_TO: testEmailAddress("hello"),
    EMAIL_CAMPAIGN_ADMIN_INBOX: testEmailAddress("admin"),
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
  });
});

test("binds the mobile update secrets only to the API once their versions are pinned", () => {
  const mobileSecrets = (environment: Record<string, string>) => {
    const result = runEntrypoint(environment);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()).secrets.filter(
      ({ environmentVariable }: { environmentVariable: string }) =>
        environmentVariable.startsWith("MOBILE_UPDATES_")
    );
  };

  // The deploy job passes an unset repository variable as an empty string.
  expect(mobileSecrets({})).toEqual([]);
  expect(
    mobileSecrets({
      GCP_PRODUCTION_MOBILE_UPDATES_SIGNING_PRIVATE_KEY_VERSION: "",
      GCP_PRODUCTION_MOBILE_UPDATES_PUBLISH_TOKEN_VERSION: "",
    })
  ).toEqual([]);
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

test("binds the analytics warehouse source token to the API and the webhooks service once its version is pinned", () => {
  const sourceTokenSecrets = (environment: Record<string, string>) => {
    const result = runEntrypoint(environment);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()).secrets.filter(
      ({ environmentVariable }: { environmentVariable: string }) =>
        environmentVariable === "ANALYTICS_WAREHOUSE_SOURCE_TOKEN"
    );
  };

  expect(sourceTokenSecrets({})).toEqual([]);
  expect(
    sourceTokenSecrets({
      GCP_PRODUCTION_ANALYTICS_WAREHOUSE_SOURCE_TOKEN_VERSION: "",
    })
  ).toEqual([]);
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

test("binds the Dotypos reservation webhook secret only to the webhooks service once its version is pinned", () => {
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
      GCP_PRODUCTION_DOTYPOS_RESERVATION_WEBHOOK_SECRET_VERSION: "",
    })
  ).toEqual([]);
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

test("advertises the webhooks origin only when the deploy job sets it, apart from the mapping", () => {
  const configured = (environment: Record<string, string>) => {
    const result = runEntrypoint(environment);
    expect(result.exitCode).toBe(0);
    const { webhooksCustomDomain, webhooksOrigin } = JSON.parse(
      result.stdout.toString()
    );
    return { webhooksCustomDomain, webhooksOrigin };
  };

  expect(configured({ WORKSPACE_WEBHOOKS_ORIGIN: "" })).toEqual({
    webhooksCustomDomain: undefined,
    webhooksOrigin: undefined,
  });
  // A mapped domain whose certificate is still pending is not advertised.
  expect(
    configured({
      WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN: "webhooks.workspace.deskohub.cz",
    })
  ).toEqual({
    webhooksCustomDomain: "webhooks.workspace.deskohub.cz",
    webhooksOrigin: undefined,
  });
  expect(
    configured({
      WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN: "webhooks.workspace.deskohub.cz",
      WORKSPACE_WEBHOOKS_ORIGIN: "https://webhooks.workspace.deskohub.cz",
    })
  ).toEqual({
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
    ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202608",
  });
  expect(result.exitCode).not.toBe(0);
});

test("the production deploy job passes every optional secret version and plain setting to the stack config", async () => {
  const workflow = await Bun.file(
    new URL(
      "../../../.github/workflows/deploy-workspace-production.yml",
      import.meta.url
    )
  ).text();
  const passed = (name: string) =>
    workflow.includes(`      ${name}: \${{ vars.${name} }}\n`);
  for (const name of [
    ...optionalSecrets.map((secret) => secret.versionVariable),
    ...backendPlainVariables,
    "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
    "GCP_PRODUCTION_ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_VERSION",
    "WORKSPACE_WEBHOOKS_CUSTOM_DOMAIN",
    "WORKSPACE_WEBHOOKS_ORIGIN",
  ]) {
    expect({ name, passed: passed(name) }).toEqual({ name, passed: true });
  }
});
