import { describe, expect, test } from "bun:test";
import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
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
}: {
  readonly prNumber?: number;
  readonly headSha?: string;
  readonly headRef?: string;
  readonly imageFill?: string;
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
  };
};

/** The one container's environment of a role's props. */
const envOf = (props: ReturnType<typeof previewEnvironmentServiceProps>) =>
  props.template.containers.flatMap((container) => container.env);

const bindingNames = [
  "WORKSPACE_SERVICE_ROLE",
  "WORKSPACE_DEPLOYMENT_STAGE",
  "WORKSPACE_PREVIEW_COMMIT_SHA",
  "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
  "WORKSPACE_PREVIEW_BRANCH_TAG",
  "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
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
      scaling: { minInstanceCount: 0, maxInstanceCount: max },
      template: {
        revision,
        labels,
        serviceAccount:
          resources.service_accounts[role === "api" ? "api" : "worker"],
        scaling: { minInstanceCount: 0, maxInstanceCount: max },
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
                name: "DATABASE_URL",
                valueSource: {
                  secretKeyRef: {
                    secret: `${environment_id}-database`,
                    version: "3",
                  },
                },
              },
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

  test.each(roles)("binds %s with six plain values and one secret", (role) => {
    const env = envOf(previewEnvironmentServiceProps(role, targetFor()));
    const plain = env.filter((item) => !("valueSource" in item));
    expect(plain.map((item) => item.name).sort()).toEqual(
      [...bindingNames].sort()
    );
    expect(
      env.filter((item) => "valueSource" in item).map((item) => item.name)
    ).toEqual(["DATABASE_URL"]);
  });

  test("keeps concurrent PRs on disjoint services, accounts and secrets", () => {
    const first = targetFor({ prNumber: 42 });
    const second = targetFor({ prNumber: 43, imageFill: "b" });
    for (const role of roles) {
      const a = previewEnvironmentServiceProps(role, first);
      const b = previewEnvironmentServiceProps(role, second);
      expect(a.serviceId).not.toBe(b.serviceId);
      expect(a.template.revision).not.toBe(b.template.revision);
      expect(a.template.serviceAccount).not.toBe(b.template.serviceAccount);
      expect(a.labels["deskohub-preview-environment"]).not.toBe(
        b.labels["deskohub-preview-environment"]
      );
      const secretOf = (props: typeof a) =>
        envOf(props).find((item) => item.name === "DATABASE_URL");
      expect(secretOf(a)).not.toEqual(secretOf(b));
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
});
