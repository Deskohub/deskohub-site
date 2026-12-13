import { createHash } from "node:crypto";
import {
  nightlyWorkerServices,
  previewAutomationQueues,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { Schema } from "effect";

const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const region = "europe-west1";
const registry = `${region}-docker.pkg.dev/${project}`;
const queueId = previewAutomationQueues.nightly;
const schedulerService = nightlyWorkerServices["scheduler-worker"];
const tasksService = nightlyWorkerServices["tasks-worker"];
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
  const publicOrigin = checked(
    "NIGHTLY_PUBLIC_ORIGIN",
    env.NIGHTLY_PUBLIC_ORIGIN,
    /^https:\/\/deskohub-workspace-site-[a-z0-9-]+\.vercel\.app$/
  );
  const secrets = [
    {
      variable: "DATABASE_URL",
      name: "workspace-nightly-database",
      version: version("NIGHTLY_DATABASE_VERSION"),
    },
    {
      variable: "BETTER_AUTH_SECRETS",
      name: "workspace-nightly-signing",
      version: version("NIGHTLY_SIGNING_VERSION"),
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
        publicOrigin,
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
    // Cloud Run revisions are immutable. Keep the traffic URL stable on retry.
    revisionSuffix: `${tag}-v2`,
    image,
    commit,
    publicOrigin,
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

const ServiceReadback = Schema.Struct({
  metadata: Schema.Struct({
    annotations: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
  status: Schema.Struct({
    traffic: Schema.Array(
      Schema.Struct({
        tag: Schema.optional(Schema.String),
        revisionName: Schema.String,
      })
    ),
  }),
});
const RevisionReadback = Schema.Struct({
  spec: Schema.Struct({
    serviceAccountName: Schema.optional(Schema.String),
    containers: Schema.Array(
      Schema.Struct({
        image: Schema.String,
        env: Schema.optional(
          Schema.Array(
            Schema.Struct({
              name: Schema.String,
              valueFrom: Schema.optional(
                Schema.Struct({
                  secretKeyRef: Schema.optional(
                    Schema.Struct({
                      name: Schema.String,
                      key: Schema.String,
                    })
                  ),
                })
              ),
            })
          )
        ),
      })
    ),
  }),
  status: Schema.Struct({
    imageDigest: Schema.optional(Schema.String),
    conditions: Schema.Array(
      Schema.Struct({ type: Schema.String, status: Schema.String })
    ),
  }),
});
const InvokerPolicy = Schema.Struct({
  bindings: Schema.optional(
    Schema.Array(
      Schema.Struct({
        role: Schema.String,
        members: Schema.Array(Schema.String),
      })
    )
  ),
});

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

const gcloudErrorLine = (stderr: string) => {
  const lines = stderr.trim().split(/\r?\n/);
  const line =
    lines.find((entry) => entry.trimStart().startsWith("ERROR:")) ?? lines[0];
  return line?.replace(/[\w+.-]+:\/\/\S+/g, "") ?? "";
};

const httpErrorStatus = (line: string) =>
  line.match(/\bHTTP(?:Error|\s+status)?\s+([45][0-9]{2})\b/i)?.[1];

const gcloudErrorDetail = (stderr: string) => {
  // Free-form stderr can include request values. Keep only known error labels.
  const line = gcloudErrorLine(stderr);
  const status = httpErrorStatus(line);
  const reason = line
    .match(
      /\b(?:ABORTED|UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|PERMISSION_DENIED|NOT_FOUND|INVALID_ARGUMENT|UNAUTHENTICATED|FAILED_PRECONDITION|INTERNAL|permission denied|does not have permission|backend temporarily overloaded)\b/i
    )?.[0]
    .toUpperCase();
  return [status && `HTTP ${status}`, reason].filter(Boolean).join(" ");
};

const isTransientGcloudError = (stderr: string) => {
  const line = gcloudErrorLine(stderr);
  const status = httpErrorStatus(line);
  if (status) {
    return /^(?:429|500|502|503|504)$/.test(status);
  }
  return /\b(?:ABORTED|UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED)\b/i.test(
    line
  );
};

const displayReadback = (value: string | undefined, format: RegExp) => {
  if (value === undefined) {
    return "missing";
  }
  return format.test(value) ? value : "invalid";
};

const nightlyGcloud = (run: Gcloud) => {
  const scoped = (args: string[], locationFlag: string) =>
    run([
      ...args,
      `--project=${project}`,
      `--${locationFlag}=${region}`,
      "--quiet",
    ]);
  const requireSuccess = (result: ReturnType<Gcloud>, action: string) => {
    if (result.exitCode !== 0) {
      const detail = gcloudErrorDetail(result.stderr);
      throw new Error(
        `gcloud could not ${action} (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`
      );
    }
    return result.stdout;
  };

  return { scoped, requireSuccess };
};

const nightlyQueueState = (run: Gcloud) => {
  const { scoped, requireSuccess } = nightlyGcloud(run);
  const queue = scoped(
    ["tasks", "queues", "describe", queueId, "--format=json"],
    "location"
  );
  if (queue.exitCode !== 0 && queue.stderr.includes("NOT_FOUND")) {
    return "absent";
  }
  const queueConfig = JSON.parse(requireSuccess(queue, "read nightly queue"));
  if (queueConfig.httpTarget || queueConfig.state !== "RUNNING") {
    throw new Error(
      "Nightly queue must be running and use the per-task HTTP target"
    );
  }
  return "ready";
};

export const checkNightlyQueue = (run: Gcloud = gcloud) => {
  if (nightlyQueueState(run) === "absent") return;
  const { scoped, requireSuccess } = nightlyGcloud(run);
  if (
    requireSuccess(
      scoped(
        [
          "tasks",
          "list",
          `--queue=${queueId}`,
          "--limit=1",
          "--format=value(name)",
        ],
        "location"
      ),
      "check the previous nightly generation has drained"
    ).trim()
  ) {
    throw new Error("The previous nightly generation still has queued work");
  }
};

const purgeNightlyQueue = (run: Gcloud = gcloud) => {
  if (nightlyQueueState(run) === "absent") return;
  const { scoped, requireSuccess } = nightlyGcloud(run);
  requireSuccess(
    scoped(["tasks", "queues", "purge", queueId], "location"),
    "purge retired nightly automation tasks"
  );
};

export const deployNightlyWorkers = (plan: Plan, run: Gcloud = gcloud) => {
  const { scoped, requireSuccess } = nightlyGcloud(run);
  if (nightlyQueueState(run) === "absent") {
    requireSuccess(
      scoped(
        ["tasks", "queues", "create", queueId, "--max-retry-duration=604800s"],
        "location"
      ),
      "create nightly queue"
    );
  } else {
    checkNightlyQueue(run);
  }

  const sharedEnvironment = {
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PUBLIC_ORIGIN: plan.publicOrigin,
    WORKSPACE_TASKS_PROJECT_ID: project,
    WORKSPACE_TASKS_LOCATION: region,
    WORKSPACE_TASKS_AUDIENCE: plan.tasksOrigin,
    WORKSPACE_TASKS_INVOKER_EMAIL: plan.tasksInvokerEmail,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: plan.tasksTaggedOrigin,
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: queueId,
  };
  requireSuccess(
    scoped(
      [
        "tasks",
        "queues",
        "add-iam-policy-binding",
        queueId,
        "--role=roles/cloudtasks.enqueuer",
        `--member=serviceAccount:${plan.runtimeEmail}`,
      ],
      "location"
    ),
    "grant the nightly worker access to enqueue automation units"
  );

  const deploy = (
    service: string,
    invoker: string,
    environment: Record<string, string>
  ) => {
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
          "--memory=1Gi",
          "--cpu-throttling",
          "--cpu-boost",
          "--no-allow-unauthenticated",
          "--invoker-iam-check",
          "--ingress=all",
          `--revision-suffix=${plan.revisionSuffix}`,
          `--tag=${plan.tag}`,
          `--set-env-vars=${envVars}`,
          `--set-secrets=${secrets}`,
        ],
        "region"
      ),
      `deploy ${service}`
    );
    const grantInvocation = () =>
      scoped(
        [
          "run",
          "services",
          "add-iam-policy-binding",
          service,
          "--role=roles/run.invoker",
          "--condition=None",
          `--member=serviceAccount:${invoker}`,
        ],
        "region"
      );
    let grant = grantInvocation();
    if (grant.exitCode !== 0 && isTransientGcloudError(grant.stderr)) {
      Bun.sleepSync(1000);
      grant = grantInvocation();
    }
    requireSuccess(grant, `grant invocation of ${service}`);

    const readback = <A>(
      schema: Schema.Decoder<A>,
      args: string[],
      description: string
    ): A => {
      const output = requireSuccess(
        scoped([...args, "--format=json"], "region"),
        description
      );
      try {
        return Schema.decodeUnknownSync(schema)(JSON.parse(output));
      } catch {
        throw new Error(
          `Invalid Cloud Run readback while trying to ${description}`
        );
      }
    };
    const serviceState = readback(
      ServiceReadback,
      ["run", "services", "describe", service],
      `read ${service}`
    );
    const revisionName = `${service}-${plan.revisionSuffix}`;
    const revision = readback(
      RevisionReadback,
      ["run", "revisions", "describe", revisionName],
      `read the tagged ${service} revision`
    );
    const policy = readback(
      InvokerPolicy,
      ["run", "services", "get-iam-policy", service],
      `read the ${service} IAM policy`
    );
    const container = revision.spec.containers[0];
    const database = container?.env?.find(({ name }) => name === "DATABASE_URL")
      ?.valueFrom?.secretKeyRef;
    const secretName = "workspace-nightly-database";
    const secretVersion = plan.secrets[0]?.version;
    const acceptedSecretNames = [
      secretName,
      `projects/${projectNumber}/secrets/${secretName}`,
      `projects/${project}/secrets/${secretName}`,
    ];
    const traffic = serviceState.status.traffic;
    const taggedRevision = traffic.find(({ tag }) => tag === plan.tag);
    const revisionTags = traffic
      .filter(
        ({ revisionName: name, tag }) =>
          name === revisionName && tag !== undefined
      )
      .map(({ tag }) => displayReadback(tag, /^[a-z0-9-]{1,63}$/));
    const image = container?.image;
    const resolvedImage = image?.includes("@")
      ? image
      : revision.status.imageDigest;
    const mismatches: string[] = [];
    if (
      serviceState.metadata.annotations?.[
        "run.googleapis.com/invoker-iam-disabled"
      ] === "true"
    ) {
      mismatches.push("invoker-iam-disabled");
    }
    if (taggedRevision?.revisionName !== revisionName) {
      mismatches.push(
        `traffic-tag (expected ${plan.tag} on ${revisionName}, got tags ${revisionTags.join(", ") || "missing"} on expected revision and revision ${displayReadback(taggedRevision?.revisionName, /^[a-z0-9-]{1,63}$/)} for expected tag)`
      );
    }
    if (
      !revision.status.conditions.some(
        ({ type, status }) => type === "Ready" && status === "True"
      )
    ) {
      mismatches.push("revision-ready");
    }
    if (revision.spec.serviceAccountName !== plan.runtimeEmail) {
      mismatches.push(
        `service-account (expected ${plan.runtimeEmail}, got ${displayReadback(revision.spec.serviceAccountName, /^[a-z0-9.-]+@[a-z0-9.-]+\.gserviceaccount\.com$/)})`
      );
    }
    if (resolvedImage !== plan.image) {
      mismatches.push("image");
    }
    if (!database || !acceptedSecretNames.includes(database.name)) {
      mismatches.push(
        `database-secret-name (expected ${acceptedSecretNames.join(" or ")}, got ${displayReadback(database?.name, /^(?:projects\/[a-z0-9-]+\/secrets\/)?[\w-]{1,255}$/)})`
      );
    }
    if (!database || database.key !== secretVersion) {
      mismatches.push(
        `database-secret-version (expected ${secretVersion}, got ${displayReadback(database?.key, /^(?:[0-9]+|[a-z][a-z0-9_-]{0,62})$/i)})`
      );
    }
    if (
      policy.bindings?.some(
        ({ members }) =>
          members.includes("allUsers") ||
          members.includes("allAuthenticatedUsers")
      )
    ) {
      mismatches.push("public-iam");
    }
    if (
      !policy.bindings?.some(
        ({ role, members }) =>
          role === "roles/run.invoker" &&
          members.includes(`serviceAccount:${invoker}`)
      )
    ) {
      mismatches.push("invoker-iam");
    }
    if (mismatches.length > 0) {
      throw new Error(
        `The ${service} readback differs from the nightly deployment plan: ${mismatches.join("; ")}`
      );
    }
  };
  deploy(tasksService, plan.tasksInvokerEmail, {
    WORKSPACE_SERVICE_ROLE: "tasks-worker",
  });
  deploy(schedulerService, plan.schedulerInvokerEmail, {
    WORKSPACE_SERVICE_ROLE: "scheduler-worker",
    WORKSPACE_SCHEDULER_AUDIENCE: plan.schedulerOrigin,
    WORKSPACE_SCHEDULER_INVOKER_EMAIL: plan.schedulerInvokerEmail,
  });
};

if (import.meta.main) {
  try {
    const [mode, extra] = Bun.argv.slice(2);
    if (
      extra ||
      (mode !== "plan" &&
        mode !== "deploy" &&
        mode !== "check-queue" &&
        mode !== "purge-queue")
    ) {
      throw new Error(
        "Usage: bun nightly-workers.ts plan|deploy|check-queue|purge-queue"
      );
    }
    if (mode !== "plan" && process.env.NIGHTLY_DATABASE_LEASE_HELD !== "true") {
      throw new Error(
        "Hold the synthetic preview database lease before managing nightly workers"
      );
    }
    if (mode === "check-queue") {
      checkNightlyQueue();
      process.exit(0);
    }
    if (mode === "purge-queue") {
      purgeNightlyQueue();
      process.exit(0);
    }
    const plan = nightlyWorkerPlan(process.env);
    if (mode === "deploy") {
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
