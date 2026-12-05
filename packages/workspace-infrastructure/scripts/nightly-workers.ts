import { createHash } from "node:crypto";

const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const region = "europe-west1";
const registry = `${region}-docker.pkg.dev/${project}`;
const queueId = "workspace-email-automation-unit-nightly";
const schedulerService = "workspace-scheduler-nightly";
const tasksService = "workspace-tasks-nightly";
const dotyposFields = [
  "API_URL",
  "BRANCH_ID",
  "CLIENT_ID",
  "CLIENT_SECRET",
  "CLOUD_ID",
  "EMPLOYEE_ID",
  "REFRESH_TOKEN",
];
const calendarFields = [
  "PRIVATE_KEY",
  "SALES_ID",
  "SERVICE_ACCOUNT_EMAIL",
  "WORKSPACE_LIMITATIONS_ID",
];
const commitPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const versionPattern = /^[1-9][0-9]*$/;
const repositoryPathPattern = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;
const accountPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

const checked = (name: string, value: string | undefined, pattern: RegExp) => {
  if (!value || !pattern.test(value) || value.trim() !== value) {
    throw new Error(`Invalid or missing ${name}`);
  }
  return value;
};

const origin = (service: string, tag?: string) =>
  `https://${tag ? `${tag}---` : ""}${service}-${projectNumber}.${region}.run.app`;

const secretName = (prefix: string, key: string) =>
  `${prefix}-${key.toLowerCase().replaceAll("_", "-")}`;

export const nightlyWorkerPlan = (env: NodeJS.ProcessEnv) => {
  const commit = checked(
    "NIGHTLY_COMMIT_SHA",
    env.NIGHTLY_COMMIT_SHA,
    commitPattern
  );
  const digest = checked(
    "NIGHTLY_IMAGE_DIGEST",
    env.NIGHTLY_IMAGE_DIGEST,
    digestPattern
  );
  const repository =
    env.NIGHTLY_IMAGE_REPOSITORY ??
    `${registry}/workspace-backend-preview/backend-nightly`;
  if (!repository.startsWith(`${registry}/`)) {
    throw new Error("NIGHTLY_IMAGE_REPOSITORY must be in the sandbox registry");
  }
  checked(
    "NIGHTLY_IMAGE_REPOSITORY",
    repository.slice(registry.length + 1),
    repositoryPathPattern
  );
  const account = (variable: string, name: string) => {
    const domain = `@${project}.iam.gserviceaccount.com`;
    const email = env[variable] ?? `${name}${domain}`;
    if (!email.endsWith(domain)) {
      throw new Error(`${variable} must be a sandbox service account`);
    }
    checked(variable, email.slice(0, -domain.length), accountPattern);
    return email;
  };
  const runtimeEmail = account(
    "NIGHTLY_RUNTIME_EMAIL",
    "workspace-nightly-runtime"
  );
  const tasksInvokerEmail = account(
    "NIGHTLY_TASKS_INVOKER_EMAIL",
    "workspace-nightly-tasks"
  );
  const schedulerInvokerEmail = account(
    "NIGHTLY_SCHEDULER_INVOKER_EMAIL",
    "workspace-nightly-scheduler"
  );
  if (
    new Set([runtimeEmail, tasksInvokerEmail, schedulerInvokerEmail]).size !== 3
  ) {
    throw new Error("Nightly runtime and invoker identities must be distinct");
  }
  const version = (key: string) => checked(key, env[key], versionPattern);
  const secrets = [
    {
      variable: "DATABASE_URL",
      name: "workspace-nightly-database",
      version: version("NIGHTLY_DATABASE_VERSION"),
    },
    ...dotyposFields.map((field) => ({
      variable: `DOTYPOS_${field}`,
      name: secretName("workspace-backend-preview-dotypos", field),
      version: version(`PREVIEW_DOTYPOS_${field}_VERSION`),
    })),
    ...calendarFields.map((field) => ({
      variable: `GOOGLE_CALENDAR_${field}`,
      name: secretName("workspace-nightly-google-calendar", field),
      version: version(`NIGHTLY_GOOGLE_CALENDAR_${field}_VERSION`),
    })),
  ];
  const image = `${repository}@${digest}`;
  const generation = createHash("sha256")
    .update(
      JSON.stringify([
        commit,
        image,
        secrets,
        runtimeEmail,
        tasksInvokerEmail,
        schedulerInvokerEmail,
      ])
    )
    .digest("hex")
    .slice(0, 16);
  const tag = `g-${generation}`;
  const schedulerOrigin = origin(schedulerService);
  const tasksOrigin = origin(tasksService);
  const schedulerTaggedOrigin = origin(schedulerService, tag);
  const tasksTaggedOrigin = origin(tasksService, tag);
  return {
    project,
    region,
    tag,
    image,
    commit,
    queueId,
    secrets,
    schedulerOrigin,
    schedulerTaggedOrigin,
    tasksOrigin,
    tasksTaggedOrigin,
    runtimeEmail,
    schedulerInvokerEmail,
    tasksInvokerEmail,
    iam: [
      ...secrets.map(({ name }) => ({
        resource: `secret:${name}`,
        role: "roles/secretmanager.secretAccessor",
        principal: runtimeEmail,
      })),
      {
        resource: `queue:${queueId}`,
        role: "roles/cloudtasks.enqueuer",
        principal: runtimeEmail,
      },
      {
        resource: `serviceAccount:${tasksInvokerEmail}`,
        role: "roles/iam.serviceAccountUser",
        principal: runtimeEmail,
      },
      {
        resource: `service:${tasksService}`,
        role: "roles/run.invoker",
        principal: tasksInvokerEmail,
      },
      {
        resource: `service:${schedulerService}`,
        role: "roles/run.invoker",
        principal: schedulerInvokerEmail,
      },
      {
        resource: `serviceAccount:${schedulerInvokerEmail}`,
        role: "roles/iam.serviceAccountOpenIdTokenCreator",
        principal: "nightly runner",
      },
      {
        resource: `serviceAccount:${runtimeEmail}`,
        role: "roles/iam.serviceAccountUser",
        principal: "nightly deployer",
      },
      {
        resource: `project:${project}`,
        role: "roles/cloudtasks.serviceAgent",
        principal: `service-${projectNumber}@gcp-sa-cloudtasks.iam.gserviceaccount.com`,
      },
    ],
  };
};

type Plan = ReturnType<typeof nightlyWorkerPlan>;
type Gcloud = (args: string[]) => {
  exitCode: number;
  stdout: string;
  stderr: string;
};
const gcloud: Gcloud = (args) => {
  const result = Bun.spawnSync(["gcloud", ...args], { stdin: "ignore" });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

export const deployNightlyWorkers = (plan: Plan, run: Gcloud = gcloud) => {
  const scoped = (args: string[], locationFlag: string) =>
    run([
      ...args,
      `--project=${project}`,
      `--${locationFlag}=${region}`,
      "--quiet",
    ]);
  const requireSuccess = (result: ReturnType<Gcloud>, action: string) => {
    if (result.exitCode !== 0) {
      throw new Error(`gcloud could not ${action} (exit ${result.exitCode})`);
    }
    return result.stdout;
  };

  const queue = scoped(
    ["tasks", "queues", "describe", queueId, "--format=json"],
    "location"
  );
  if (queue.exitCode !== 0 && queue.stderr.includes("NOT_FOUND")) {
    requireSuccess(
      scoped(
        ["tasks", "queues", "create", queueId, "--max-retry-duration=604800s"],
        "location"
      ),
      "create nightly queue"
    );
  } else {
    const queueConfig = JSON.parse(requireSuccess(queue, "read nightly queue"));
    if (queueConfig.httpTarget || queueConfig.state !== "RUNNING") {
      throw new Error(
        "Nightly queue must be running and use the per-task HTTP target"
      );
    }
  }

  const sharedEnvironment = {
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_TASKS_PROJECT_ID: project,
    WORKSPACE_TASKS_LOCATION: region,
    WORKSPACE_TASKS_AUDIENCE: plan.tasksOrigin,
    WORKSPACE_TASKS_INVOKER_EMAIL: plan.tasksInvokerEmail,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: plan.tasksTaggedOrigin,
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: queueId,
  };
  const deploy = (service: string, environment: Record<string, string>) => {
    const envVars = Object.entries({ ...sharedEnvironment, ...environment })
      .map(([key, value]) => `${key}=${value}`)
      .join(",");
    const secrets = plan.secrets
      .map(({ variable, name, version }) => `${variable}=${name}:${version}`)
      .join(",");
    requireSuccess(
      scoped(
        [
          "run",
          "deploy",
          service,
          `--image=${plan.image}`,
          `--update-labels=workspace-nightly-commit=${plan.commit}`,
          `--service-account=${plan.runtimeEmail}`,
          "--timeout=300s",
          "--no-allow-unauthenticated",
          "--invoker-iam-check",
          "--ingress=all",
          `--revision-suffix=${plan.tag}`,
          `--tag=${plan.tag}`,
          `--set-env-vars=${envVars}`,
          `--set-secrets=${secrets}`,
        ],
        "region"
      ),
      `deploy ${service}`
    );
  };
  deploy(tasksService, { WORKSPACE_SERVICE_ROLE: "tasks-worker" });
  deploy(schedulerService, {
    WORKSPACE_SERVICE_ROLE: "scheduler-worker",
    WORKSPACE_SCHEDULER_AUDIENCE: plan.schedulerOrigin,
    WORKSPACE_SCHEDULER_INVOKER_EMAIL: plan.schedulerInvokerEmail,
  });
};

if (import.meta.main) {
  try {
    const [mode, extra] = Bun.argv.slice(2);
    if (extra || (mode !== "plan" && mode !== "deploy")) {
      throw new Error("Usage: bun nightly-workers.ts plan|deploy");
    }
    const plan = nightlyWorkerPlan(process.env);
    if (mode === "deploy") {
      if (process.env.NIGHTLY_DATABASE_LEASE_HELD !== "true") {
        throw new Error(
          "Hold the synthetic preview database lease before deployment"
        );
      }
      deployNightlyWorkers(plan);
    }
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "Nightly worker deployment failed"
    );
    process.exitCode = 1;
  }
}
