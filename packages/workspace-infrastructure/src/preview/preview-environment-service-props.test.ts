import { describe, expect, test } from "bun:test";
import {
  desiredPreviewEnvironment,
  previewDeploymentSecret,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";

import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import type { PreviewEnvironmentTarget } from "./preview-environment-target";

const roles = [
  "api",
  "tasks-worker",
  "scheduler-worker",
] as const satisfies ReadonlyArray<PreviewRole>;

const headA = "0123456789abcdef0123456789abcdef01234567";
const headB = "fedcba9876543210fedcba9876543210fedcba98";
const digest = (fill: string) => `sha256:${fill.repeat(64)}`;

const targetFor = ({
  prNumber = 42,
  headSha = headA,
  headRef = "feature/synthetic",
  imageFill = "a",
  endpointFill = "d",
}: {
  readonly prNumber?: number;
  readonly headSha?: string;
  readonly headRef?: string;
  readonly imageFill?: string;
  readonly endpointFill?: string;
} = {}): PreviewEnvironmentTarget => {
  const desired = desiredPreviewEnvironment({
    repository_id: 1015951989,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: headRef,
  });
  return {
    desired,
    image: `${desired.resources.image_repository}@${digest(imageFill)}`,
    deploymentId: `dpl_synthetic${prNumber}`,
    neonBranchId: `br-synthetic-${prNumber}`,
    databaseVersion: "3",
    databaseEndpoint: endpointFill.repeat(64),
    callbackOriginDigest: "7".repeat(64),
  };
};

/** The tasks worker's tagged head origin, spelled out from its parts. */
const workerOriginOf = (target: PreviewEnvironmentTarget) =>
  `https://${target.desired.version.revision_tag}---${target.desired.resources.services["tasks-worker"]}-759037106024.europe-west1.run.app`;

/** A target whose declared tasks-worker origin is replaced. */
const withWorkerOrigin = (
  target: PreviewEnvironmentTarget,
  origin: string
): PreviewEnvironmentTarget => ({
  ...target,
  desired: {
    ...target.desired,
    resources: {
      ...target.desired.resources,
      service_origins: {
        ...target.desired.resources.service_origins,
        "tasks-worker": origin,
      },
    },
  },
});

/** The plain value one binding of a role's props carries. */
const bindingValueOf = (
  props: ReturnType<typeof previewEnvironmentServiceProps>,
  name: string
) => {
  const item = envOf(props).find((entry) => entry.name === name);
  return item && "value" in item ? item.value : undefined;
};

/** The one container's environment of a role's props. */
const envOf = (props: ReturnType<typeof previewEnvironmentServiceProps>) =>
  props.template.containers.flatMap((container) => container.env);

const applicationSettingsVariable = "WORKSPACE_PREVIEW_APPLICATION_SETTINGS";

const forbiddenOverrideVariables = [
  "BETTER_AUTH_SECRETS",
  "CHECKOUT_PAY_STATE_KEYS",
  "RESERVATION_ACCESS_TOKEN_SECRET",
  "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
  "WORKSPACE_PUBLIC_ORIGIN",
  "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
] as const;

const accountingSnapshotKeyPrefix = "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_";

const bindingNames = [
  "WORKSPACE_SERVICE_ROLE",
  "WORKSPACE_DEPLOYMENT_STAGE",
  "WORKSPACE_PREVIEW_COMMIT_SHA",
  "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
  "WORKSPACE_PREVIEW_BRANCH_TAG",
  "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
  "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
  "WORKSPACE_PREVIEW_WORKER_ORIGIN",
];

describe("previewEnvironmentServiceProps", () => {
  test.each(roles)("declares exactly the canonical %s service", (role) => {
    const target = targetFor();
    const { resources, version, branch, environment_id } = target.desired;
    const serviceId = resources.services[role];
    const revision = `${serviceId}-c-${headA.slice(0, 16)}`;
    const labels = {
      "deskohub-preview-environment": environment_id,
      "deskohub-preview-repository": "1015951989",
      "deskohub-preview-pr": "42",
      "deskohub-preview-commit": headA,
    };
    const max = role === "api" ? 3 : 1;
    expect(previewEnvironmentServiceProps(role, target)).toEqual({
      serviceId,
      location: "europe-west1",
      invokerIamDisabled: false,
      labels,
      scaling: { maxInstanceCount: max },
      template: {
        revision,
        labels,
        serviceAccount:
          resources.service_accounts[role === "api" ? "api" : "worker"],
        scaling: { maxInstanceCount: max },
        containers: [
          {
            image: target.image,
            env: [
              { name: "WORKSPACE_SERVICE_ROLE", value: role },
              { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "preview" },
              { name: "WORKSPACE_PREVIEW_COMMIT_SHA", value: headA },
              {
                name: "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
                value: "dpl_synthetic42",
              },
              {
                name: "WORKSPACE_PREVIEW_BRANCH_TAG",
                value: branch.backend_branch_tag,
              },
              {
                name: "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
                value: "br-synthetic-42",
              },
              {
                name: "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
                value: "d".repeat(64),
              },
              {
                name: "WORKSPACE_PREVIEW_WORKER_ORIGIN",
                value: `https://c-${headA.slice(0, 16)}---${resources.services["tasks-worker"]}-759037106024.europe-west1.run.app`,
              },
              ...(role === "tasks-worker"
                ? [
                    {
                      name: "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256",
                      value: "7".repeat(64),
                    },
                  ]
                : []),
              {
                name: "WORKSPACE_PREVIEW_RUNTIME_BINDING",
                valueSource: {
                  secretKeyRef: {
                    secret: previewDeploymentSecret(
                      environment_id,
                      target.deploymentId
                    ).secretId,
                    version: "1",
                  },
                },
              },
              {
                name: "DATABASE_URL",
                valueSource: {
                  secretKeyRef: {
                    secret: `${environment_id}-database`,
                    version: "3",
                  },
                },
              },
              ...(role === "api" || role === "tasks-worker"
                ? [
                    {
                      name: applicationSettingsVariable,
                      valueSource: {
                        secretKeyRef: {
                          secret: `${environment_id}-settings`,
                          version: "1",
                        },
                      },
                    },
                  ]
                : []),
            ],
            resources: {
              limits: { memory: "1Gi" },
              cpuIdle: true,
              startupCpuBoost: true,
            },
            ports: [{ containerPort: 8080 }],
            startupProbe: { httpGet: { path: "/healthz", port: 8080 } },
          },
        ],
      },
      traffic: [
        {
          type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
          revision,
          percent: 100,
          tag: version.revision_tag,
        },
      ],
    });
  });

  test.each(roles)(
    "binds %s to its declared values, approved record, database and application settings secret only where required",
    (role) => {
      const env = envOf(previewEnvironmentServiceProps(role, targetFor()));
      const plain = env.filter((item) => !("valueSource" in item));
      expect(plain.map((item) => item.name).sort()).toEqual(
        [
          ...bindingNames,
          ...(role === "tasks-worker"
            ? ["WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256"]
            : []),
        ].sort()
      );
      expect(
        env.filter((item) => "valueSource" in item).map((item) => item.name)
      ).toEqual(
        role === "scheduler-worker"
          ? ["WORKSPACE_PREVIEW_RUNTIME_BINDING", "DATABASE_URL"]
          : [
              "WORKSPACE_PREVIEW_RUNTIME_BINDING",
              "DATABASE_URL",
              applicationSettingsVariable,
            ]
      );
      for (const item of env) {
        expect(forbiddenOverrideVariables).not.toContain(item.name);
        expect(item.name.startsWith(accountingSnapshotKeyPrefix)).toBe(false);
      }
    }
  );

  test("scheduler-worker shares the worker Google service account with tasks-worker while omitting the application settings env binding", () => {
    const target = targetFor();
    const tasks = previewEnvironmentServiceProps("tasks-worker", target);
    const scheduler = previewEnvironmentServiceProps(
      "scheduler-worker",
      target
    );
    expect(scheduler.template.serviceAccount).toBe(
      target.desired.resources.service_accounts.worker
    );
    expect(scheduler.template.serviceAccount).toBe(
      tasks.template.serviceAccount
    );
    expect(
      envOf(tasks).find((item) => item.name === applicationSettingsVariable)
    ).toEqual({
      name: applicationSettingsVariable,
      valueSource: {
        secretKeyRef: {
          secret: `${target.desired.environment_id}-settings`,
          version: "1",
        },
      },
    });
    expect(
      envOf(scheduler).find((item) => item.name === applicationSettingsVariable)
    ).toBeUndefined();
  });

  test.each(roles)(
    "only the tasks worker reacts to a changed callback origin, checked on %s",
    (role) => {
      const target = targetFor();
      const previous = previewEnvironmentServiceProps(role, target);
      const changed = previewEnvironmentServiceProps(role, {
        ...target,
        callbackOriginDigest: "8".repeat(64),
      });
      if (role === "tasks-worker") {
        expect(envOf(changed)).toContainEqual({
          name: "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256",
          value: "8".repeat(64),
        });
        expect(changed).not.toEqual(previous);
      } else {
        expect(changed).toEqual(previous);
      }
    }
  );

  test("keeps concurrent PRs on disjoint services, accounts and secrets", () => {
    const first = targetFor({ prNumber: 42 });
    const second = targetFor({
      prNumber: 43,
      imageFill: "b",
      endpointFill: "e",
    });
    for (const role of roles) {
      const a = previewEnvironmentServiceProps(role, first);
      const b = previewEnvironmentServiceProps(role, second);
      expect(a.serviceId).not.toBe(b.serviceId);
      expect(a.template.revision).not.toBe(b.template.revision);
      expect(a.template.serviceAccount).not.toBe(b.template.serviceAccount);
      expect(a.labels["deskohub-preview-environment"]).not.toBe(
        b.labels["deskohub-preview-environment"]
      );
      const secretOf = (props: typeof a, name = "DATABASE_URL") =>
        envOf(props).find((item) => item.name === name);
      expect(secretOf(a)).not.toEqual(secretOf(b));
      if (role === "scheduler-worker") {
        expect(secretOf(a, applicationSettingsVariable)).toBeUndefined();
        expect(secretOf(b, applicationSettingsVariable)).toBeUndefined();
      } else {
        expect(secretOf(a, applicationSettingsVariable)).toEqual({
          name: applicationSettingsVariable,
          valueSource: {
            secretKeyRef: {
              secret: `${first.desired.environment_id}-settings`,
              version: "1",
            },
          },
        });
        expect(secretOf(b, applicationSettingsVariable)).toEqual({
          name: applicationSettingsVariable,
          valueSource: {
            secretKeyRef: {
              secret: `${second.desired.environment_id}-settings`,
              version: "1",
            },
          },
        });
        expect(secretOf(a, applicationSettingsVariable)).not.toEqual(
          secretOf(b, applicationSettingsVariable)
        );
      }
      expect(bindingValueOf(a, "WORKSPACE_PREVIEW_DATABASE_ENDPOINT")).toBe(
        "d".repeat(64)
      );
      expect(bindingValueOf(b, "WORKSPACE_PREVIEW_DATABASE_ENDPOINT")).toBe(
        "e".repeat(64)
      );
      expect(bindingValueOf(a, "WORKSPACE_PREVIEW_WORKER_ORIGIN")).toBe(
        workerOriginOf(first)
      );
      expect(bindingValueOf(b, "WORKSPACE_PREVIEW_WORKER_ORIGIN")).toBe(
        workerOriginOf(second)
      );
      expect(bindingValueOf(a, "WORKSPACE_PREVIEW_WORKER_ORIGIN")).not.toBe(
        bindingValueOf(b, "WORKSPACE_PREVIEW_WORKER_ORIGIN")
      );
      for (const props of [a, b]) {
        const id = props.labels["deskohub-preview-environment"];
        expect(props.serviceId.startsWith(`${id}-`)).toBe(true);
        expect(props.template.serviceAccount.startsWith(`${id}-`)).toBe(true);
      }
    }
  });

  test("moves a PR's whole service to a new head", () => {
    const before = targetFor({ headSha: headA });
    const after = targetFor({ headSha: headB, imageFill: "b" });
    for (const role of roles) {
      const a = previewEnvironmentServiceProps(role, before);
      const b = previewEnvironmentServiceProps(role, after);
      expect(b.serviceId).toBe(a.serviceId);
      expect(b.template.serviceAccount).toBe(a.template.serviceAccount);
      expect(b.template.revision).toBe(
        `${b.serviceId}-c-${headB.slice(0, 16)}`
      );
      expect(b.template.revision).not.toBe(a.template.revision);
      expect(b.labels["deskohub-preview-commit"]).toBe(headB);
      expect(b.template.labels).toEqual(b.labels);
      expect(b.traffic).toEqual([
        {
          type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
          revision: b.template.revision,
          percent: 100,
          tag: `c-${headB.slice(0, 16)}`,
        },
      ]);
      const commit = envOf(b).find(
        (item) => item.name === "WORKSPACE_PREVIEW_COMMIT_SHA"
      );
      expect(commit).toEqual({
        name: "WORKSPACE_PREVIEW_COMMIT_SHA",
        value: headB,
      });
      expect(bindingValueOf(b, "WORKSPACE_PREVIEW_WORKER_ORIGIN")).toBe(
        workerOriginOf(after)
      );
      expect(workerOriginOf(after)).toContain(`c-${headB.slice(0, 16)}---`);
      expect(bindingValueOf(b, "WORKSPACE_PREVIEW_WORKER_ORIGIN")).not.toBe(
        bindingValueOf(a, "WORKSPACE_PREVIEW_WORKER_ORIGIN")
      );
    }
  });

  test("follows the head ref for the branch tag only", () => {
    const one = targetFor({ headRef: "feature/one" });
    const two = targetFor({ headRef: "feature/two" });
    const tagOf = (target: PreviewEnvironmentTarget) =>
      envOf(previewEnvironmentServiceProps("api", target)).find(
        (item) => item.name === "WORKSPACE_PREVIEW_BRANCH_TAG"
      );
    expect(tagOf(one)).not.toEqual(tagOf(two));
    expect(previewEnvironmentServiceProps("api", one).template.revision).toBe(
      previewEnvironmentServiceProps("api", two).template.revision
    );
  });

  test("binds every role to the tasks worker's head origin", () => {
    const target = targetFor();
    const origins = roles.map((role) =>
      bindingValueOf(
        previewEnvironmentServiceProps(role, target),
        "WORKSPACE_PREVIEW_WORKER_ORIGIN"
      )
    );
    expect(origins).toEqual(roles.map(() => workerOriginOf(target)));
  });

  test.each([
    "https://wp-a272a6-42-tasks-759037106024.europe-west1.run.app/",
    "https://wp-a272a6-42-tasks-759037106024.europe-west1.run.app/rpc",
    "http://wp-a272a6-42-tasks-759037106024.europe-west1.run.app",
    "https://wp-a272a6-42-tasks.example.com",
    "https://g-0123456789abcdef---wp-a272a6-42-tasks-759037106024.europe-west1.run.app",
    `https://${"a".repeat(60)}.run.app`,
    "",
  ])("refuses the declared worker origin %p", (origin) => {
    const target = withWorkerOrigin(targetFor(), origin);
    for (const role of roles) {
      expect(() => previewEnvironmentServiceProps(role, target)).toThrow(
        "Invalid preview worker origin"
      );
    }
  });
});

test("an updated deployment replaces the service binding pin without changing that PR's database pin", () => {
  const base = targetFor();
  const next = {
    ...targetFor({ headSha: headB }),
    deploymentId: "dpl_replacement42",
  };
  const sibling = targetFor({ prNumber: 43 });
  for (const role of roles) {
    const pinned = (target: PreviewEnvironmentTarget) =>
      envOf(previewEnvironmentServiceProps(role, target)).filter(
        (item) => "valueSource" in item
      );
    const previous = pinned(base);
    const changed = pinned(next);
    const other = pinned(sibling);
    expect(changed[0]).not.toEqual(previous[0]);
    expect(changed[1]).toEqual(previous[1]);
    expect(other[0]).not.toEqual(previous[0]);
    expect(other[1]).not.toEqual(previous[1]);
    if (role === "scheduler-worker") {
      expect(previous).toHaveLength(2);
      expect(changed).toHaveLength(2);
    } else {
      expect(previous).toHaveLength(3);
      expect(changed[2]).toEqual(previous[2]);
      expect(other[2]).not.toEqual(previous[2]);
      expect(changed[2]).toEqual({
        name: applicationSettingsVariable,
        valueSource: {
          secretKeyRef: {
            secret: `${base.desired.environment_id}-settings`,
            version: "1",
          },
        },
      });
    }
    expect(changed[0]).toEqual({
      name: "WORKSPACE_PREVIEW_RUNTIME_BINDING",
      valueSource: {
        secretKeyRef: {
          secret: previewDeploymentSecret(
            base.desired.environment_id,
            next.deploymentId
          ).secretId,
          version: "1",
        },
      },
    });
  }
});
