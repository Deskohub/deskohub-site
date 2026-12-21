import { describe, expect, test } from "bun:test";
import {
  previewAdmissionGrants,
  previewDeliverySteps,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewSandboxProjectNumber,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import {
  applyDeliveryOperation,
  applyUpdatedDeliveryOperation,
} from "./preview-delivery-operation";
import {
  applyDeliveryRetirement,
  applyUpdatedDeliveryRetirement,
} from "./preview-delivery-retirement";
import {
  createSecretDeliveryStage,
  mutateRowJson,
} from "./preview-delivery-retirement.test-utils";
import {
  applyGrantRetirement,
  applyUpdatedGrantRetirement,
} from "./preview-grant-retirement";
import {
  applyQueueRemovalPlan,
  applyUpdatedQueueRemoval,
} from "./preview-queue-removal";

const loadAction = (name: string) =>
  import(
    new URL(
      `../../../../.github/actions/workspace-backend-preview/${name}.mjs`,
      import.meta.url
    ).href
  );
const approved = async () => {
  const { independentReopenings } = await import(
    new URL("./reopen-updated-preview.test-utils.mjs", import.meta.url).href
  );
  const reset = await independentReopenings("publishing");
  const scenario = reset();
  const { rolloutSource } = await loadAction("changed-build");
  const { settledRestoration } = await loadAction("reopening-inventory");
  const { queueName } = await loadAction("queue.test-utils");
  const before = await settledRestoration(rolloutSource(scenario.options));
  expect(before).toBeDefined();
  const { stage } = before;
  const { options, prior, entry, writes } = scenario;
  const { mock, run, desired } = prior;
  const request = options.request;
  const accessToken = Redacted.make<string>(options.sandboxAccessToken);
  const bindings = before.evidence.next.bindings;
  const sibling = () =>
    [...mock.storage.objects].filter(([key]) => !key.startsWith(run.prefix));
  const other = structuredClone(sibling());
  const stable = () => {
    expect(sibling()).toEqual(other);
    expect(entry("__lease__")).toBeUndefined();
    for (const id of Object.values(previewServiceLogicalIds)) {
      const row = entry(id);
      if (row) {
        const value = JSON.parse(row.text);
        expect(value.status).toBe("updated");
        expect(value).not.toHaveProperty("old");
        expect(value.attr.generation).toBe("2");
      }
    }
  };
  return {
    ...scenario,
    stage,
    entry,
    writes,
    stable,
    queueName,
    desired,
    base: { request, accessToken, bindings },
  };
};

test("only plans for updated services may take an approved second deployment through retirement", async () => {
  const { stage, entry, stable, queueName, desired, base, now, prior } =
    await approved();
  let generations: Readonly<Record<string, string>> = stage.generations;
  stable();
  const authorize = async () => true;
  const keep = async <
    T extends { generations: Readonly<Record<string, string>> },
  >(
    operation: Promise<T | undefined>,
    label: string
  ) => {
    const result = await operation;
    if (!result) throw new Error(`Unconfirmed removal ${label}`);
    generations = result.generations;
    stable();
    for (const [id, pin] of Object.entries(generations))
      expect(entry(id)?.generation).toBe(pin);
  };
  const publishing = [...previewQueueTopics];
  for (const action of ["frontend", "api"] as const) {
    const grant = previewAdmissionGrants[action];
    const policyEtag = stage.services.grants[grant.logicalId];
    const input = {
      ...base,
      generations,
      action,
      policyEtag,
      publishing,
      authorize,
      updated: true,
    };
    expect(await applyGrantRetirement(input)).toBeUndefined();
    stable();
    await keep(applyUpdatedGrantRetirement(input), action);
    expect(entry(grant.logicalId)).toBeUndefined();
  }
  for (const topic of previewQueueTopics) {
    const input = {
      ...base,
      generations,
      action: "queue" as const,
      policyEtag: stage.progress[topic].etag,
      publishing,
      authorize,
    };
    await keep(applyUpdatedGrantRetirement(input), topic);
    publishing.shift();
  }
  let absent = "";
  now.during = (url: URL, init: RequestInit) => {
    if (init.method === "GET" && url.href === absent)
      return Response.json(
        { error: { code: 404, status: "NOT_FOUND", message: "gone" } },
        { status: 404 }
      );
  };
  const remaining = [...previewQueueTopics];
  for (const topic of previewQueueTopics) {
    const input = {
      ...base,
      generations,
      policyEtag: "AAAB",
      remaining,
      remove: async (
        _desired: typeof desired,
        removed: string,
        owned: () => Promise<boolean>
      ) => {
        expect(removed).toBe(topic);
        expect(await owned()).toBe(true);
        absent = `https://cloudtasks.googleapis.com/v2/${queueName(desired, topic)}`;
        return true;
      },
    };
    expect(await applyQueueRemovalPlan(input)).toBeUndefined();
    stable();
    await keep(applyUpdatedQueueRemoval(input), topic);
    expect(entry(previewQueueLogicalIds[topic])).toBeUndefined();
    remaining.shift();
  }
  const { grants } = stage.services;
  const settingsSecretName = `projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(desired.environment_id, "settings")}`;
  const policies = new Map([
    ["tasks-worker", grants[previewServiceInvokerLogicalIds["tasks-worker"]]],
    [
      "scheduler-worker",
      grants[previewServiceInvokerLogicalIds["scheduler-worker"]],
    ],
    ["database", stage.foundation.access],
    [
      "settings",
      prior.mock.sandbox.secrets.get(settingsSecretName)?.accessPolicy?.etag,
    ],
    ["tasks-invoker", stage.foundation.accountPolicies["tasks-invoker"]],
  ]);
  for (const step of previewDeliverySteps) {
    const next = { ...base, generations, stepId: step.id };
    const first = step.rows.at(0);
    if (!first) throw new Error("A retirement step must have a row");
    const { attr } = JSON.parse(entry(first.logicalId).text);
    if (step.kind === "grant") {
      const input = {
        ...next,
        policyEtag: policies.get(step.target),
        authorize: async (owned: () => Promise<boolean>) => owned(),
      };
      if (step.id === "tasks-worker-invoker")
        expect(await applyDeliveryRetirement(input)).toBeUndefined();
      await keep(applyUpdatedDeliveryRetirement(input), step.id);
    } else {
      const urls = {
        service: `https://run.googleapis.com/v2/${attr.name}`,
        account: `https://iam.googleapis.com/v1/projects/${attr.project}/serviceAccounts/${encodeURIComponent(attr.email)}`,
        secret: `https://secretmanager.googleapis.com/v1/projects/${attr.project}/secrets/${attr.secretId}`,
      };
      const target = urls[step.kind];
      let calls = 0;
      const input = {
        ...next,
        identity: attr.uid ?? attr.uniqueId ?? attr.etag,
        serviceGeneration: "2",
        remove: async (owned: () => Promise<boolean>) => {
          calls++;
          expect(await owned()).toBe(true);
          absent = target;
          return true;
        },
      };
      if (step.kind === "service") {
        expect(await applyDeliveryOperation(input)).toBeUndefined();
        for (const count of ["1", "3", "0", "02", "1001"]) {
          expect(
            await applyUpdatedDeliveryOperation({
              ...input,
              serviceGeneration: count,
            })
          ).toBeUndefined();
          stable();
          expect(calls).toBe(0);
        }
      }
      await keep(applyUpdatedDeliveryOperation(input), step.id);
      expect(calls).toBe(1);
    }
    for (const { logicalId } of step.rows)
      expect(entry(logicalId)).toBeUndefined();
  }
  expect(generations).toEqual({});
}, 150000);

describe("updated delivery retirement refusals for settings-access", () => {
  const settingsSecretId = previewFoundationSecrets.settings.secret;
  const settingsAccessors = previewFoundationSecrets.settings.accessors;

  test("applyUpdatedDeliveryRetirement refuses settings-access when a settings row has status updated or step order is violated", async () => {
    const stage = await createSecretDeliveryStage({
      fromStepId: "settings-access",
    });
    const secretEntry = stage.object(settingsSecretId);
    const apiEntry = stage.object(settingsAccessors.api);
    if (!secretEntry || !apiEntry) throw new Error("Missing settings rows");
    const originalSecret = secretEntry.text;
    const originalApi = apiEntry.text;

    secretEntry.text = mutateRowJson(originalSecret, { status: "updated" });
    expect(
      await applyUpdatedDeliveryRetirement({
        bindings: stage.bindings,
        accessToken: stage.accessToken,
        request: stage.request,
        generations: stage.generations,
        stepId: "settings-access",
        policyEtag: stage.secrets.settings.policy.etag,
        authorize: async () => true,
      })
    ).toBeUndefined();
    secretEntry.text = originalSecret;

    apiEntry.text = mutateRowJson(originalApi, { status: "updated" });
    expect(
      await applyUpdatedDeliveryRetirement({
        bindings: stage.bindings,
        accessToken: stage.accessToken,
        request: stage.request,
        generations: stage.generations,
        stepId: "settings-access",
        policyEtag: stage.secrets.settings.policy.etag,
        authorize: async () => true,
      })
    ).toBeUndefined();
    apiEntry.text = originalApi;
    expect(stage.rowWrites()).toEqual([]);
    expect(stage.gcpCalls).toEqual([]);

    // Step order: settings-access refused while database-secret still remains.
    const earlier = await createSecretDeliveryStage({
      fromStepId: "database-secret",
    });
    expect(
      await applyUpdatedDeliveryRetirement({
        bindings: earlier.bindings,
        accessToken: earlier.accessToken,
        request: earlier.request,
        generations: earlier.generations,
        stepId: "settings-access",
        policyEtag: earlier.secrets.settings.policy.etag,
        authorize: async () => true,
      })
    ).toBeUndefined();
    expect(earlier.gcpCalls).toEqual([]);
  });
});
