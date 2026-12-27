import { describe, expect, test } from "bun:test";
import { Queue } from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret } from "@alchemy.run/gcp/SecretManager";
import {
  previewAccountLogicalIds,
  previewEnvironmentSecretId,
  previewEnvironmentState,
  previewFoundationLogicalIds,
  previewFoundationSecrets,
  previewQueueInvokerGrantLogicalIds,
  previewQueueLogicalIds,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { previewAction } from "./preview-environment.test-utils";
import { foundationTypes } from "./preview-environment-deploy";
import { createPreviewFoundation } from "./preview-foundation-creation";

const { foundationProvider } = await import(
  new URL("./foundation-deploy.test-utils.mjs", import.meta.url).href
);
const { setup } = await previewAction("provider-inventory.test-utils");

interface Call {
  readonly url: URL;
  readonly method: string;
  readonly body?: string;
}

interface FoundationRun {
  readonly prefix: string;
  readonly desired: {
    readonly environment_id: string;
    readonly resources: {
      readonly project: string;
      readonly region: string;
      readonly service_accounts: Readonly<Record<string, string>>;
      readonly queues: Readonly<Record<string, string>>;
    };
  };
  readonly options: {
    readonly sandboxAccessToken: string;
    readonly request: (url: string, init: RequestInit) => Promise<Response>;
  };
}

const prNumber = 1878;
const settingsCreateTime = "2026-12-16T09:05:00.654321Z";

const numberedSecretName = (
  environmentId: string,
  purpose: "database" | "settings"
) =>
  `projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(environmentId, purpose)}`;

const createFoundation = (
  run: FoundationRun,
  authorize: (logicalId: string) => Promise<boolean> = async () => true
) =>
  createPreviewFoundation({
    prNumber,
    accessToken: Redacted.make(run.options.sandboxAccessToken),
    request: run.options.request,
    authorize,
  });

describe("foundationTypes", () => {
  test("includes every foundation parent and direct grant with its exact Alchemy type", () => {
    expect(Object.isFrozen(foundationTypes)).toBe(true);
    expect(Object.keys(foundationTypes).sort()).toEqual(
      [...previewFoundationLogicalIds].sort()
    );
    for (const id of Object.values(previewAccountLogicalIds)) {
      expect(foundationTypes[id]).toBe(IAM.ServiceAccount.Type);
    }
    for (const id of Object.values(previewQueueLogicalIds)) {
      expect(foundationTypes[id]).toBe(Queue.Type);
    }
    for (const { secret, accessors } of Object.values(
      previewFoundationSecrets
    )) {
      expect(foundationTypes[secret]).toBe(Secret.Type);
      for (const grantId of Object.values(accessors)) {
        expect(foundationTypes[grantId]).toBe(IAM.Member.Type);
      }
    }
    expect(
      foundationTypes[previewQueueInvokerGrantLogicalIds.tokenCreator]
    ).toBe(IAM.Member.Type);
    for (const grantId of Object.values(
      previewQueueInvokerGrantLogicalIds.actAs
    )) {
      expect(foundationTypes[grantId]).toBe(IAM.Member.Type);
    }
  });
});

describe("createPreviewFoundation", () => {
  test("checkpoints each pending row before authorization and returns the exact frozen receipt", async () => {
    const mock = foundationProvider();
    const run: FoundationRun = mock.forPr(
      setup(),
      prNumber,
      undefined,
      (call: Call, current: FoundationRun) => {
        if (
          call.method === "POST" &&
          call.url.pathname.endsWith("/secrets") &&
          call.url.searchParams.get("secretId")?.endsWith("-settings")
        ) {
          const settingsSecretName = numberedSecretName(
            current.desired.environment_id,
            "settings"
          );
          return Response.json({
            ...mock.resources.get(settingsSecretName),
            createTime: settingsCreateTime,
          });
        }
      }
    );
    const authorized: string[] = [];

    const receipt = await createFoundation(run, async (logicalId) => {
      authorized.push(logicalId);
      const row = mock.storage.objects.get(`${run.prefix}${logicalId}.json`);
      expect(row).toBeDefined();
      expect(JSON.parse(row?.text ?? "{}").status).toBe("creating");
      return true;
    });

    if (!receipt) throw new Error("Expected a confirmed foundation receipt");
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.generations)).toBe(true);
    expect(Object.isFrozen(receipt.identities)).toBe(true);
    expect(Object.keys(receipt).sort()).toEqual([
      "access",
      "generations",
      "identities",
      "invoker",
      "settingsAccess",
    ]);

    const { environment_id: envId, resources } = run.desired;
    const dbEntry = mock.sandbox.secrets.get(
      numberedSecretName(envId, "database")
    );
    const settingsEntry = mock.sandbox.secrets.get(
      numberedSecretName(envId, "settings")
    );
    const invokerPolicy = mock.sandbox.queues.invokerPolicies.get(
      resources.service_accounts["tasks-invoker"]
    );

    expect(receipt.access).toBe(dbEntry.accessPolicy.etag);
    expect(receipt.settingsAccess).toBe(settingsEntry.accessPolicy.etag);
    expect(receipt.invoker).toBe(invokerPolicy.etag);
    expect(
      new Set([receipt.access, receipt.settingsAccess, receipt.invoker]).size
    ).toBe(3);

    const expectedIdentities = {
      [previewFoundationSecrets.database.secret]:
        dbEntry.secret.live.createTime,
      [previewFoundationSecrets.settings.secret]: settingsCreateTime,
      ...Object.fromEntries(
        Object.entries(previewAccountLogicalIds).map(([role, logicalId]) => [
          logicalId,
          mock.sandbox.accounts.get(
            `projects/${previewSandboxProject}/serviceAccounts/${resources.service_accounts[role]}`
          ).live.uniqueId,
        ])
      ),
      ...Object.fromEntries(
        Object.entries(previewQueueLogicalIds).map(([topic, logicalId]) => [
          logicalId,
          `projects/${resources.project}/locations/${resources.region}/queues/${resources.queues[topic]}`,
        ])
      ),
    };
    expect(receipt.identities).toEqual(expectedIdentities);
    expect(
      receipt.identities[previewFoundationSecrets.settings.secret]
    ).not.toBe(receipt.identities[previewFoundationSecrets.database.secret]);

    expect([...authorized].sort()).toEqual(
      [...previewFoundationLogicalIds].sort()
    );
    expect(receipt.generations).toEqual(
      Object.fromEntries(
        previewFoundationLogicalIds.map((id) => {
          const stored = mock.storage.objects.get(`${run.prefix}${id}.json`);
          expect(JSON.parse(stored?.text ?? "{}").status).toBe("created");
          return [id, stored?.generation ?? ""];
        })
      )
    );
    expect(mock.storage.objects.has(`${run.prefix}__lease__.json`)).toBe(false);
  });

  test.each([
    previewFoundationSecrets.database.secret,
    previewFoundationSecrets.settings.secret,
    previewFoundationSecrets.settings.accessors.api,
  ])(
    "stops without writing %s when authorization is denied and refuses to resume the interrupted stage",
    async (deniedId) => {
      const mock = foundationProvider();
      const run: FoundationRun = mock.forPr(setup(), prNumber);

      expect(
        await createFoundation(run, async (logicalId) => logicalId !== deniedId)
      ).toBeUndefined();
      expect(mock.storage.objects.has(`${run.prefix}__lease__.json`)).toBe(
        false
      );

      const envId = run.desired.environment_id;
      if (deniedId === previewFoundationSecrets.database.secret) {
        expect(
          mock.resources.has(
            `projects/${previewSandboxProject}/secrets/${previewEnvironmentSecretId(envId, "database")}`
          )
        ).toBe(false);
      } else if (deniedId === previewFoundationSecrets.settings.secret) {
        expect(
          mock.resources.has(
            `projects/${previewSandboxProject}/secrets/${previewEnvironmentSecretId(envId, "settings")}`
          )
        ).toBe(false);
      } else {
        const settingsPolicy = mock.sandbox.secrets.get(
          numberedSecretName(envId, "settings")
        )?.accessPolicy;
        const apiMember = `serviceAccount:${run.desired.resources.service_accounts.api}`;
        expect(
          settingsPolicy?.bindings.some((binding: { members: string[] }) =>
            binding.members.includes(apiMember)
          ) ?? false
        ).toBe(false);
      }

      const writesBeforeRetry = mock.writes.length;
      expect(await createFoundation(run)).toBeUndefined();
      expect(mock.writes).toHaveLength(writesBeforeRetry);
      expect(mock.storage.objects.has(`${run.prefix}__lease__.json`)).toBe(
        false
      );
    }
  );

  test("refuses settings secret creation if the GCS stage changes before authorization completes", async () => {
    const mock = foundationProvider();
    const run: FoundationRun = mock.forPr(setup(), prNumber);
    const settingsId = previewFoundationSecrets.settings.secret;
    const settingsSecretId = previewEnvironmentSecretId(
      run.desired.environment_id,
      "settings"
    );

    expect(
      await createFoundation(run, async (logicalId) => {
        if (logicalId === settingsId) {
          const key = `${run.prefix}${settingsId}.json`;
          mock.storage.put(key, mock.storage.objects.get(key)?.text ?? "{}");
        }
        return true;
      })
    ).toBeUndefined();
    expect(
      mock.writes.some(
        (call: Call) =>
          call.url.pathname.endsWith("/secrets") &&
          call.url.searchParams.get("secretId") === settingsSecretId
      )
    ).toBe(false);
    expect(mock.storage.objects.has(`${run.prefix}__lease__.json`)).toBe(false);
  });

  test("refuses to adopt a pre-existing settings secret in Google or an interrupted settings row in state", async () => {
    const existingGoogle = foundationProvider();
    const googleRun: FoundationRun = existingGoogle.forPr(setup(), prNumber);
    const envId = googleRun.desired.environment_id;
    const settingsSecretId = previewEnvironmentSecretId(envId, "settings");
    existingGoogle.resources.set(
      `projects/${previewSandboxProject}/secrets/${settingsSecretId}`,
      {
        name: numberedSecretName(envId, "settings"),
        replication: {
          userManaged: {
            replicas: [{ location: googleRun.desired.resources.region }],
          },
        },
        createTime: settingsCreateTime,
        labels: {
          "alchemy-stack": previewEnvironmentState.stack.toLowerCase(),
          "alchemy-stage": envId,
          "alchemy-id": previewFoundationSecrets.settings.secret.toLowerCase(),
        },
      }
    );
    expect(await createFoundation(googleRun)).toBeUndefined();
    expect(
      existingGoogle.writes.some(
        (call: Call) =>
          call.url.pathname.endsWith("/secrets") &&
          call.url.searchParams.get("secretId") === settingsSecretId
      )
    ).toBe(false);
    expect(
      existingGoogle.storage.objects.has(`${googleRun.prefix}__lease__.json`)
    ).toBe(false);

    const existingState = foundationProvider();
    const stateRun: FoundationRun = existingState.forPr(setup(), prNumber);
    const settingsRowKey = `${stateRun.prefix}${previewFoundationSecrets.settings.secret}.json`;
    const seeded = existingState.storage.put(
      settingsRowKey,
      JSON.stringify({
        kind: "resource",
        resourceType: Secret.Type,
        fqn: previewFoundationSecrets.settings.secret,
        logicalId: previewFoundationSecrets.settings.secret,
        instanceId: "interrupted-instance",
        providerVersion: 0,
        downstream: [],
        bindings: [],
        props: { secretId: settingsSecretId },
        status: "creating",
      })
    );
    expect(await createFoundation(stateRun)).toBeUndefined();
    expect(existingState.writes).toEqual([]);
    expect(existingState.storage.objects.get(settingsRowKey)).toEqual(seeded);
    expect(
      existingState.storage.objects.has(`${stateRun.prefix}__lease__.json`)
    ).toBe(false);
  });

  test("refuses a settings secret create or policy fault without retrying or patching", async () => {
    const faults: ReadonlyArray<
      (
        call: Call,
        envId: string,
        region: string,
        settingsSecretId: string
      ) => Response | undefined
    > = [
      (call, envId, region, settingsSecretId) =>
        call.method === "POST" &&
        call.url.searchParams.get("secretId") === settingsSecretId
          ? Response.json({
              name: numberedSecretName(envId, "database"),
              replication: {
                userManaged: { replicas: [{ location: region }] },
              },
              createTime: "2026-11-30T00:00:00Z",
              labels: {
                "alchemy-stack": previewEnvironmentState.stack.toLowerCase(),
                "alchemy-stage": envId,
                "alchemy-id":
                  previewFoundationSecrets.database.secret.toLowerCase(),
              },
            })
          : undefined,
      (call, _envId, _region, settingsSecretId) =>
        call.method === "POST" &&
        call.url.pathname.endsWith(`/${settingsSecretId}:setIamPolicy`)
          ? Response.json({
              version: 1,
              etag: "AQI=",
              bindings: JSON.parse(call.body ?? "{}").policy?.bindings ?? [],
            })
          : undefined,
    ];

    for (const inject of faults) {
      const mock = foundationProvider();
      let faultCalls = 0;
      const run: FoundationRun = mock.forPr(
        setup(),
        prNumber,
        (call: Call, current: FoundationRun) => {
          const reply = inject(
            call,
            current.desired.environment_id,
            current.desired.resources.region,
            previewEnvironmentSecretId(
              current.desired.environment_id,
              "settings"
            )
          );
          if (reply) faultCalls += 1;
          return reply;
        }
      );
      expect(await createFoundation(run)).toBeUndefined();
      expect(faultCalls).toBe(1);
      expect(mock.calls.some((call: Call) => call.method === "PATCH")).toBe(
        false
      );
      expect(mock.storage.objects.has(`${run.prefix}__lease__.json`)).toBe(
        false
      );
    }
  });
});
