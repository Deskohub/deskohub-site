import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  applyDeliveryOperation,
  applyUpdatedDeliveryOperation,
} from "./preview-delivery-operation";
import {
  createSecretDeliveryStage,
  mutateRowJson,
  primaryPr,
  siblingPr,
  snapshotPrefix,
} from "./preview-delivery-retirement.test-utils";
import { initialServiceBindings } from "./preview-initial-services.test-utils";

const databaseSecretId = previewFoundationSecrets.database.secret;
const settingsSecretId = previewFoundationSecrets.settings.secret;
const settingsAccessorIds = Object.values(
  previewFoundationSecrets.settings.accessors
);

describe("applyDeliveryOperation for foundation secrets", () => {
  test("database-secret retires only the database secret and preserves settings accessors and settings secret untouched", async () => {
    const stage = await createSecretDeliveryStage({
      fromStepId: "database-secret",
    });
    const dbUrl = stage.secrets.database.url;
    const beforeSettingsSecret = stage.object(settingsSecretId);
    const beforeSettingsAccessors = settingsAccessorIds.map((id) => ({
      id,
      entry: stage.object(id),
    }));
    let calls = 0;

    const result = await applyDeliveryOperation({
      bindings: stage.bindings,
      accessToken: stage.accessToken,
      request: stage.request,
      generations: stage.generations,
      stepId: "database-secret",
      identity: stage.secrets.database.etag,
      remove: async (owned) => {
        calls += 1;
        expect(await owned()).toBe(true);
        expect(stage.rowSummary(databaseSecretId).status).toBe("deleting");
        expect(stage.object("__lease__")).toBeDefined();
        stage.secrets.database.present = false;
        return true;
      },
    });

    expect(calls).toBe(1);
    expect(result).toBeDefined();
    expect(stage.object(databaseSecretId)).toBeUndefined();
    expect(stage.object("__lease__")).toBeUndefined();

    // Settings secret and both settings accessors survive untouched at their original generations.
    expect(stage.object(settingsSecretId)).toEqual(beforeSettingsSecret);
    expect(result?.generations[settingsSecretId]).toBe(
      beforeSettingsSecret?.generation
    );
    for (const { id, entry } of beforeSettingsAccessors) {
      expect(stage.object(id)).toEqual(entry);
      expect(result?.generations[id]).toBe(entry?.generation);
    }

    // Only the database secret absence GET ran against GCP; settings secret was never queried.
    expect(stage.gcpCalls).toEqual([
      { method: "GET", url: dbUrl, body: undefined },
    ]);
    expect(stage.secrets.settings.present).toBe(true);
    expect(stage.currentSibling()).toEqual(stage.siblingSnapshot());
  });

  test("settings-secret retires only the settings secret after settings-access is gone and preserves all later rows", async () => {
    const stage = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    const settingsUrl = stage.secrets.settings.url;
    const expectedAfter = { ...stage.generations };
    delete expectedAfter[settingsSecretId];
    let calls = 0;

    const result = await applyDeliveryOperation({
      bindings: stage.bindings,
      accessToken: stage.accessToken,
      request: stage.request,
      generations: stage.generations,
      stepId: "settings-secret",
      identity: stage.secrets.settings.etag,
      remove: async (owned) => {
        calls += 1;
        expect(await owned()).toBe(true);
        expect(stage.rowSummary(settingsSecretId).status).toBe("deleting");
        expect(stage.object("__lease__")).toBeDefined();
        stage.secrets.settings.present = false;
        return true;
      },
    });

    expect(calls).toBe(1);
    expect(result).toBeDefined();
    expect(Object.isFrozen(result)).toBe(true);
    expect(result?.generations).toEqual(expectedAfter);
    expect(stage.object(settingsSecretId)).toBeUndefined();
    expect(stage.object("__lease__")).toBeUndefined();
    expect(stage.gcpCalls).toEqual([
      { method: "GET", url: settingsUrl, body: undefined },
    ]);
    expect(stage.currentSibling()).toEqual(stage.siblingSnapshot());
  });

  test("applyUpdatedDeliveryOperation retires settings-secret and database-secret with a valid serviceGeneration and refuses invalid ones", async () => {
    for (const stepId of ["database-secret", "settings-secret"] as const) {
      const purpose = stepId === "database-secret" ? "database" : "settings";
      const logicalId = previewFoundationSecrets[purpose].secret;
      const stage = await createSecretDeliveryStage({
        fromStepId: stepId,
      });
      const url = stage.secrets[purpose].url;
      let calls = 0;

      for (const badGen of ["1", "0", "02", "1001", "", "two"]) {
        expect(
          await applyUpdatedDeliveryOperation({
            bindings: stage.bindings,
            accessToken: stage.accessToken,
            request: stage.request,
            generations: stage.generations,
            stepId,
            identity: stage.secrets[purpose].etag,
            serviceGeneration: badGen,
            remove: async () => {
              calls += 1;
              return true;
            },
          })
        ).toBeUndefined();
      }
      expect(calls).toBe(0);
      expect(stage.gcpCalls).toEqual([]);

      const result = await applyUpdatedDeliveryOperation({
        bindings: stage.bindings,
        accessToken: stage.accessToken,
        request: stage.request,
        generations: stage.generations,
        stepId,
        identity: stage.secrets[purpose].etag,
        serviceGeneration: "2",
        remove: async (owned) => {
          calls += 1;
          expect(await owned()).toBe(true);
          expect(stage.rowSummary(logicalId).status).toBe("deleting");
          stage.secrets[purpose].present = false;
          return true;
        },
      });
      expect(calls).toBe(1);
      expect(result).toBeDefined();
      expect(stage.object(logicalId)).toBeUndefined();
      expect(stage.object("__lease__")).toBeUndefined();
      expect(stage.gcpCalls).toEqual([{ method: "GET", url, body: undefined }]);
      expect(stage.currentSibling()).toEqual(stage.siblingSnapshot());
    }
  });

  test("refuses wrong purpose, wrong step order, wrong PR, wrong identity, drifted generation and tampered settings-secret rows before any marker write", async () => {
    const stage = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    const entry = stage.object(settingsSecretId);
    if (!entry) throw new Error("Missing settings secret row");
    const originalText = entry.text;
    const original = JSON.parse(originalText);
    const siblingResources = previewEnvironmentResources({
      repositoryId: deskohubRepositoryId,
      prNumber: siblingPr,
    });
    const siblingSettingsId = previewEnvironmentSecretId(
      siblingResources.environment_id,
      "settings"
    );
    const dbSecretName = stage.secrets.database.secretId;

    const base = {
      bindings: stage.bindings,
      accessToken: stage.accessToken,
      request: stage.request,
      generations: stage.generations,
      stepId: "settings-secret",
      identity: stage.secrets.settings.etag,
      remove: async () => {
        throw new Error("unexpected remove callback");
      },
    };

    // Input-level refusals (wrong purpose, grant steps, wrong step order, wrong PR, wrong identity).
    for (const override of [
      { stepId: "database-secret" },
      { stepId: "settings-access" },
      { stepId: "database-access" },
      { stepId: "tasks-invocation" },
      { stepId: "api-account" },
      { stepId: "dotypos-secret" },
      { stepId: "constructor" },
      { stepId: "" },
      { identity: stage.secrets.database.etag },
      { identity: "" },
      { identity: undefined },
      { remove: undefined },
      { bindings: initialServiceBindings(siblingPr) },
      {
        bindings: {
          ...stage.bindings,
          database: { ...stage.bindings.database, version: "2" },
        },
      },
      { generations: { ...stage.generations, [settingsSecretId]: "9999" } },
    ]) {
      expect(
        await applyDeliveryOperation(Object.assign({}, base, override))
      ).toBeUndefined();
    }
    expect(stage.rowWrites()).toEqual([]);
    expect(stage.gcpCalls).toEqual([]);

    // Step-order refusal: attempting settings-secret while settings-access or database-secret still exist.
    for (const earlierStep of ["database-secret", "settings-access"] as const) {
      const earlier = await createSecretDeliveryStage({
        fromStepId: earlierStep,
      });
      expect(
        await applyDeliveryOperation({
          bindings: earlier.bindings,
          accessToken: earlier.accessToken,
          request: earlier.request,
          generations: earlier.generations,
          stepId: "settings-secret",
          identity: earlier.secrets.settings.etag,
          remove: async () => {
            throw new Error("unexpected remove callback");
          },
        })
      ).toBeUndefined();
      expect(earlier.gcpCalls).toEqual([]);
    }

    // Row-level refusals: wrong secret purpose, wrong PR, wrong project/region/type/status/policy/graph.
    for (const mutation of [
      {
        props: { ...original.props, secretId: dbSecretName },
      },
      {
        props: { ...original.props, secretId: siblingSettingsId },
      },
      {
        props: {
          ...original.props,
          replication: {
            userManaged: { replicas: [{ location: "us-central1" }] },
          },
        },
      },
      {
        attr: {
          ...original.attr,
          secretId: dbSecretName,
          name: stage.secrets.database.numberedName,
        },
      },
      {
        attr: {
          ...original.attr,
          secretId: siblingSettingsId,
          name: `projects/${previewSandboxProjectNumber}/secrets/${siblingSettingsId}`,
        },
      },
      {
        attr: { ...original.attr, project: "other-project" },
      },
      {
        attr: { ...original.attr, etag: stage.secrets.database.etag },
      },
      { status: "updated" },
      { status: "deleting" },
      { removalPolicy: "retain" },
      { removalPolicy: undefined },
      { downstream: [previewFoundationSecrets.settings.accessors.api] },
      { bindings: [{}] },
      { resourceType: "GCP.IAM.Member" },
      { adopting: true },
      { adoptionBlocked: "migrated-fqn" },
      { propsIncomplete: true },
    ]) {
      entry.text = mutateRowJson(originalText, mutation);
      expect(await applyDeliveryOperation(base)).toBeUndefined();
      expect(
        await applyUpdatedDeliveryOperation({
          ...base,
          serviceGeneration: "2",
        })
      ).toBeUndefined();
      expect(stage.rowWrites(), JSON.stringify(Object.keys(mutation))).toEqual(
        []
      );
      expect(stage.gcpCalls).toEqual([]);
    }
    entry.text = originalText;
    expect(stage.currentSibling()).toEqual(stage.siblingSnapshot());
  });

  test("ignores caller override fields and targets only settings-secret", async () => {
    const stage = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    const settingsUrl = stage.secrets.settings.url;
    const extra = {
      target: "database",
      purpose: "database",
      secretId: stage.secrets.database.secretId,
    };

    const result = await applyDeliveryOperation({
      bindings: stage.bindings,
      accessToken: stage.accessToken,
      request: stage.request,
      generations: stage.generations,
      stepId: "settings-secret",
      identity: stage.secrets.settings.etag,
      ...extra,
      remove: async (owned) => {
        expect(await owned()).toBe(true);
        stage.secrets.settings.present = false;
        return true;
      },
    });

    expect(result).toBeDefined();
    expect(stage.object(settingsSecretId)).toBeUndefined();
    expect(stage.gcpCalls).toEqual([
      { method: "GET", url: settingsUrl, body: undefined },
    ]);
  });

  test("refuses to drop settings-secret if it is still present, callback denies, absence response is malformed, or lease or row drifts, and never retries", async () => {
    // 1. Secret still returns 200 after remove returns true -> row stays deleting, no retry.
    const stillPresent = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    let calls = 0;
    const removePresent = async (owned: () => Promise<boolean>) => {
      calls += 1;
      expect(await owned()).toBe(true);
      return true;
    };
    expect(
      await applyDeliveryOperation({
        bindings: stillPresent.bindings,
        accessToken: stillPresent.accessToken,
        request: stillPresent.request,
        generations: stillPresent.generations,
        stepId: "settings-secret",
        identity: stillPresent.secrets.settings.etag,
        remove: removePresent,
      })
    ).toBeUndefined();
    expect(calls).toBe(1);
    expect(stillPresent.rowSummary(settingsSecretId).status).toBe("deleting");
    expect(stillPresent.gcpCalls).toEqual([
      {
        method: "GET",
        url: stillPresent.secrets.settings.url,
        body: undefined,
      },
    ]);
    // A second attempt with the old generations refuses without invoking remove again.
    expect(
      await applyDeliveryOperation({
        bindings: stillPresent.bindings,
        accessToken: stillPresent.accessToken,
        request: stillPresent.request,
        generations: stillPresent.generations,
        stepId: "settings-secret",
        identity: stillPresent.secrets.settings.etag,
        remove: removePresent,
      })
    ).toBeUndefined();
    expect(calls).toBe(1);

    // 2. Callback returns false -> no absence GET, row stays deleting.
    const denied = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    expect(
      await applyDeliveryOperation({
        bindings: denied.bindings,
        accessToken: denied.accessToken,
        request: denied.request,
        generations: denied.generations,
        stepId: "settings-secret",
        identity: denied.secrets.settings.etag,
        remove: async (owned) => {
          expect(await owned()).toBe(true);
          return false;
        },
      })
    ).toBeUndefined();
    expect(denied.rowSummary(settingsSecretId).status).toBe("deleting");
    expect(denied.gcpCalls).toEqual([]);

    // 3. 404 without canonical NOT_FOUND body -> refused.
    const badNotFound = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    badNotFound.setHook((url, init) => {
      if (
        init.method === "GET" &&
        url.href === badNotFound.secrets.settings.url
      ) {
        return Response.json(
          { error: { code: 404, status: "OTHER" } },
          { status: 404 }
        );
      }
      return undefined;
    });
    expect(
      await applyDeliveryOperation({
        bindings: badNotFound.bindings,
        accessToken: badNotFound.accessToken,
        request: badNotFound.request,
        generations: badNotFound.generations,
        stepId: "settings-secret",
        identity: badNotFound.secrets.settings.etag,
        remove: async () => true,
      })
    ).toBeUndefined();
    expect(badNotFound.rowSummary(settingsSecretId).status).toBe("deleting");

    // 4. Lease stolen during removal -> confirmRemoval fails and row is not deleted.
    const stolen = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    expect(
      await applyDeliveryOperation({
        bindings: stolen.bindings,
        accessToken: stolen.accessToken,
        request: stolen.request,
        generations: stolen.generations,
        stepId: "settings-secret",
        identity: stolen.secrets.settings.etag,
        remove: async (owned) => {
          stolen.storage.put(
            `${stolen.prefix}__lease__.json`,
            JSON.stringify({
              token: "other-deploy",
              expiresAt: Date.now() + 60_000,
            })
          );
          expect(await owned()).toBe(false);
          stolen.secrets.settings.present = false;
          return true;
        },
      })
    ).toBeUndefined();
    expect(stolen.rowSummary(settingsSecretId).status).toBe("deleting");

    // 5. Surviving row drifts during removal -> owned() returns false and row is not deleted.
    const drifted = await createSecretDeliveryStage({
      fromStepId: "settings-secret",
    });
    const apiAccountId = previewAccountLogicalIds.api;
    expect(
      await applyDeliveryOperation({
        bindings: drifted.bindings,
        accessToken: drifted.accessToken,
        request: drifted.request,
        generations: drifted.generations,
        stepId: "settings-secret",
        identity: drifted.secrets.settings.etag,
        remove: async (owned) => {
          drifted.storage.put(
            `${drifted.prefix}${apiAccountId}.json`,
            drifted.object(apiAccountId)?.text ?? ""
          );
          expect(await owned()).toBe(false);
          drifted.secrets.settings.present = false;
          return true;
        },
      })
    ).toBeUndefined();
    expect(drifted.rowSummary(settingsSecretId).status).toBe("deleting");
  });

  test("retiring the settings secret for PR 1879 leaves PR 1878 untouched", async () => {
    const primary = await createSecretDeliveryStage({
      prNumber: primaryPr,
      fromStepId: "settings-secret",
      seedSibling: false,
    });
    const secondary = await createSecretDeliveryStage({
      prNumber: siblingPr,
      fromStepId: "settings-secret",
      sharedStorage: primary.storage,
      seedSibling: false,
    });
    const beforePrimary = snapshotPrefix(primary.storage, primary.prefix);

    const result = await applyDeliveryOperation({
      bindings: secondary.bindings,
      accessToken: secondary.accessToken,
      request: secondary.request,
      generations: secondary.generations,
      stepId: "settings-secret",
      identity: secondary.secrets.settings.etag,
      remove: async (owned) => {
        expect(await owned()).toBe(true);
        secondary.secrets.settings.present = false;
        return true;
      },
    });

    expect(result).toBeDefined();
    expect(secondary.object(settingsSecretId)).toBeUndefined();
    expect(snapshotPrefix(primary.storage, primary.prefix)).toEqual(
      beforePrimary
    );
    expect(secondary.gcpCalls).toEqual([
      { method: "GET", url: secondary.secrets.settings.url, body: undefined },
    ]);
  });
});
